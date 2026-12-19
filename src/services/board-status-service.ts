import type { StorageService } from "./storage";
import type { TMDBService } from "../api/tmdb";
import type { MediaItem } from "../models/media";
import { MediaStatus, MediaType } from "../types/enums";
import { t } from "../i18n";
import { todayIsoDate } from "../utils/date-utils";
import { addWatchSession, updateWatchSession } from "./watch-session-service";
import { clearMovieProgress } from "./movie-progress-service";
import { importEpisodesForShow } from "./episode-import";
import { markSeasonWatched } from "./episode-status-sync";
import { getReleasedWatchableEpisodes } from "./status-service";

export const BOARD_COLUMNS = [
  {
    status: MediaStatus.WatchLater,
    get label() {
      return t("board.wishlist");
    },
    icon: "bookmark",
    color: "wishlist",
  },
  {
    status: MediaStatus.PlanToWatch,
    get label() {
      return t("board.toWatch");
    },
    icon: "list-video",
    color: "planned",
  },
  {
    status: MediaStatus.Watching,
    get label() {
      return t("status.watching");
    },
    icon: "play-circle",
    color: "watching",
  },
  {
    status: MediaStatus.WaitingForNewSeason,
    get label() {
      return t("board.awaiting");
    },
    icon: "calendar-clock",
    color: "waiting",
  },
  {
    status: MediaStatus.Completed,
    get label() {
      return t("board.watched");
    },
    icon: "check-circle-2",
    color: "watched",
  },
  {
    status: MediaStatus.OnHold,
    get label() {
      return t("status.on_hold");
    },
    icon: "pause-circle",
    color: "hold",
  },
  {
    status: MediaStatus.Dropped,
    get label() {
      return t("status.dropped");
    },
    icon: "circle-x",
    color: "dropped",
  },
] as const;

export type BoardStatus = (typeof BOARD_COLUMNS)[number]["status"];

export function boardStatus(media: MediaItem): BoardStatus {
  switch (media.status) {
    case MediaStatus.Rewatching:
      return MediaStatus.Watching;
    case MediaStatus.ComfortMedia:
    case MediaStatus.Favorite:
      return media.watchCount > 0
        ? MediaStatus.Completed
        : MediaStatus.PlanToWatch;
    default:
      return media.status;
  }
}

/** Change the current queue without removing previous watch sessions. */
export async function moveBoardMedia(
  storage: StorageService,
  tmdb: TMDBService,
  media: MediaItem,
  target: BoardStatus,
): Promise<void> {
  if (media.status === target) return;
  const today = todayIsoDate();
  if (target === MediaStatus.Completed && media.type === MediaType.Movie) {
    const sessions = await storage.watchSessions.findByMediaId(media.id);
    const active = sessions.filter((session) => session.inProgress).pop();
    if (active) {
      await updateWatchSession(storage, active.id, {
        inProgress: false,
        completedDate: today,
      });
    } else if (!sessions.some((session) => !session.inProgress)) {
      await addWatchSession(storage, { mediaId: media.id, watchDate: today });
    }
    await clearMovieProgress(storage, media.id);
  }
  if (media.type === MediaType.TVShow && target === MediaStatus.Completed) {
    // A completed drop means all currently released regular episodes have been seen.
    // Existing episode progress and dates are kept by the native episode service.
    await importEpisodesForShow(storage, tmdb, media);
    const episodes = getReleasedWatchableEpisodes(
      await storage.episodes.findByMediaId(media.id),
      new Date(),
    );
    const progress = await storage.episodeProgress.findByMediaId(media.id);
    const watched = new Set(
      progress
        .filter((record) => record.watched)
        .map((record) => record.episodeId),
    );
    const unwatched = episodes.filter((episode) => !watched.has(episode.id));
    if (unwatched.length) await markSeasonWatched(storage, unwatched, true);
  }
  // This is an explicit board choice, including movies waiting for a release.
  await storage.media.update(media.id, {
    status: target,
    lastActivityAt: new Date().toISOString(),
  });
}

export async function rateBoardMedia(
  storage: StorageService,
  media: MediaItem,
  rating: number | null,
): Promise<void> {
  const sessions = await storage.watchSessions.findByMediaId(media.id);
  const latest = sessions.filter((session) => !session.inProgress).pop();
  if (latest) await updateWatchSession(storage, latest.id, { rating });
  else if (media.status === MediaStatus.Completed && rating !== null) {
    await addWatchSession(storage, {
      mediaId: media.id,
      watchDate: todayIsoDate(),
      rating,
    });
  }
  // Rating an older viewing should not change the user's present queue.
  await storage.media.update(media.id, { status: media.status });
}
