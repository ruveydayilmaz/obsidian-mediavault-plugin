import { App, Modal, setIcon } from "obsidian";
import type { MediaItem } from "../../models/media";
import type { TMDBService } from "../../api/tmdb";
import type { StorageService } from "../../services/storage";
import type { TMDBSearchResult } from "../../types/tmdb";
import { MediaType } from "../../types/enums";
import {
  BOARD_COLUMNS,
  type BoardStatus,
} from "../../services/board-status-service";
import {
  boardSearchScore,
  expandBoardQuery,
  makeBoardSearchDocument,
  mediaSearchDocument,
  parseBoardQuery,
  rankOnlineSearch,
} from "../../services/board-search";
import { tmdbImageUrl } from "../../api/tmdb-normalize";
import { t } from "../../i18n";
import { renderPoster } from "../components/media-render";

type SearchKind = "all" | "movie" | "tv";
type SearchRow = { library: MediaItem } | { online: TMDBSearchResult };

interface FindOptions {
  query?: string;
  target: BoardStatus;
  status: (media: MediaItem) => BoardStatus;
  locate: (media: MediaItem) => void;
  move: (media: MediaItem, target: BoardStatus) => void;
  add: (result: TMDBSearchResult, target: BoardStatus) => void;
}

export class BoardFindModal extends Modal {
  private input!: HTMLInputElement;
  private results!: HTMLElement;
  private library: MediaItem[] = [];
  private local: MediaItem[] = [];
  private online: TMDBSearchResult[] = [];
  private rows: SearchRow[] = [];
  private rowElements: HTMLElement[] = [];
  private active = 0;
  private filter: SearchKind = "all";
  private target: BoardStatus;
  private generation = 0;
  private timer: number | null = null;
  private loading = false;
  private failed = false;
  private closed = false;

  constructor(
    app: App,
    private storage: StorageService,
    private tmdb: TMDBService,
    private options: FindOptions,
  ) {
    super(app);
    this.target = options.target;
  }

  async onOpen(): Promise<void> {
    this.closed = false;
    this.modalEl.addClass("mv-find-modal");
    this.setTitle(t("board.findTitle"));
    const search = this.contentEl.createDiv({ cls: "mv-find-input-wrap" });
    setIcon(search.createSpan({ cls: "mv-find-search-icon" }), "search");
    this.input = search.createEl("input", {
      type: "search",
      placeholder: t("board.findPlaceholder"),
      attr: {
        "aria-label": t("board.findLabel"),
        autocomplete: "off",
        spellcheck: "false",
      },
    });
    this.input.value = this.options.query ?? "";
    this.input.addEventListener("input", () => this.search());
    this.input.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (!this.rows.length) return;
        event.preventDefault();
        event.stopPropagation();
        this.active =
          (this.active +
            (event.key === "ArrowDown" ? 1 : -1) +
            this.rows.length) %
          this.rows.length;
        this.highlight(true);
      } else if (event.key === "Enter" && this.rows.length) {
        event.preventDefault();
        event.stopPropagation();
        this.choose(this.rows[this.active]);
      }
    });
    const toolbar = this.contentEl.createDiv({ cls: "mv-find-toolbar" });
    const filters = toolbar.createDiv({ cls: "mv-find-filters" });
    for (const [kind, label] of [
      ["all", t("common.all")],
      ["movie", t("library.filterMovies")],
      ["tv", t("board.tvAnime")],
    ] as const) {
      const button = filters.createEl("button", {
        text: label,
        attr: { "aria-pressed": String(this.filter === kind), type: "button" },
      });
      button.toggleClass("is-selected", kind === this.filter);
      button.addEventListener("click", () => {
        this.filter = kind;
        for (const child of Array.from(filters.children)) {
          child.classList.toggle("is-selected", child === button);
          child.setAttribute("aria-pressed", String(child === button));
        }
        this.search();
        this.input.focus();
      });
    }
    const destination = toolbar.createEl("label", {
      cls: "mv-find-destination",
    });
    destination.createSpan({ text: t("board.addTo") });
    const select = destination.createEl("select", {
      attr: { "aria-label": t("board.addDestination") },
    });
    for (const column of BOARD_COLUMNS)
      select.createEl("option", { value: column.status, text: column.label });
    select.value = this.target;
    select.addEventListener("change", () => {
      this.target = select.value as BoardStatus;
      this.render();
    });
    this.results = this.contentEl.createDiv({
      cls: "mv-find-results",
      attr: {
        role: "region",
        "aria-label": t("board.searchResults"),
        "aria-live": "polite",
      },
    });
    this.library = await this.storage.media.getAll();
    if (this.closed) return;
    this.search();
    this.input.focus();
    this.input.select();
  }

  onClose(): void {
    this.closed = true;
    this.generation++;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.contentEl.empty();
  }

  private search(): void {
    const generation = ++this.generation;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    const raw = this.input.value.trim();
    const query = parseBoardQuery(raw);
    const filtered = this.library.filter(
      (media) =>
        this.filter === "all" ||
        media.type ===
          (this.filter === "movie" ? MediaType.Movie : MediaType.TVShow),
    );
    this.local = raw
      ? filtered
          .map((media) => ({
            media,
            score: boardSearchScore(mediaSearchDocument(media), query),
          }))
          .filter(({ score }) => score > 0)
          .sort(
            (a, b) =>
              b.score - a.score || a.media.title.localeCompare(b.media.title),
          )
          .slice(0, 8)
          .map(({ media }) => media)
      : [...filtered]
          .sort((a, b) =>
            (b.lastActivityAt ?? b.updatedAt).localeCompare(
              a.lastActivityAt ?? a.updatedAt,
            ),
          )
          .slice(0, 5);
    this.online = [];
    this.active = 0;
    this.failed = false;
    this.loading = raw.length >= 2 && !!this.storage.settings.get().tmdbApiKey;
    this.render();
    if (!this.loading) return;
    this.timer = window.setTimeout(
      () => void this.searchOnline(raw, generation),
      230,
    );
  }

  private async searchOnline(raw: string, generation: number): Promise<void> {
    const kinds: ("movie" | "tv")[] =
      this.filter === "all" ? ["movie", "tv"] : [this.filter];
    const query = parseBoardQuery(raw);
    const request = async (text: string) => {
      const settled = await Promise.allSettled(
        kinds.map((kind) => this.tmdb.searchMedia(text, kind)),
      );
      return {
        items: settled.flatMap((result) =>
          result.status === "fulfilled" ? result.value.items : [],
        ),
        failed: settled.every((result) => result.status === "rejected"),
      };
    };
    let result = await request(expandBoardQuery(raw));
    if (this.closed || generation !== this.generation) return;
    if (
      !result.failed &&
      !result.items.some(
        (item) => boardSearchScoreForResult(item, query) > 0,
      ) &&
      query.words.length > 1
    ) {
      const words = query.words.filter(
        (word) => word.length >= 4 && !/^\d+$/.test(word),
      );
      const longest = [...words].sort((a, b) => b.length - a.length)[0];
      if (longest) {
        const fallback = await request(longest);
        if (this.closed || generation !== this.generation) return;
        result.items.push(...fallback.items);
      }
    }
    const selected = this.rows[this.active];
    const key = (item: TMDBSearchResult) => `${item.mediaKind}:${item.tmdbId}`;
    const owned = new Set(
      this.library.map(
        (item) =>
          `${item.type === MediaType.Movie ? "movie" : "tv"}:${item.tmdbId}`,
      ),
    );
    const unique = [
      ...new Map(result.items.map((item) => [key(item), item])).values(),
    ].filter((item) => !owned.has(key(item)));
    this.online = rankOnlineSearch(unique, query).slice(0, 10);
    this.loading = false;
    this.failed = result.failed;
    this.render(selected);
  }

  private render(selected?: SearchRow): void {
    if (this.closed || !this.results) return;
    this.results.empty();
    this.rows = [];
    this.rowElements = [];
    if (this.local.length) {
      this.results.createEl("h3", {
        text: this.input.value.trim()
          ? t("common.inLibrary")
          : t("board.recentlyUpdated"),
      });
      for (const media of this.local) this.renderRow({ library: media });
    } else if (this.input.value.trim())
      this.results.createDiv({
        cls: "mv-find-feedback",
        text: t("board.noLocalMatches"),
      });
    if (
      this.online.length ||
      this.loading ||
      this.failed ||
      this.input.value.trim().length >= 2
    ) {
      this.results.createEl("h3", { text: t("board.searchTmdb") });
      if (this.loading)
        this.results.createDiv({
          cls: "mv-find-feedback",
          text: t("board.searching"),
        });
      else if (this.failed) {
        const error = this.results.createDiv({ cls: "mv-find-feedback" });
        error.createSpan({ text: t("board.searchFailed") });
        error
          .createEl("button", { text: t("common.retry") })
          .addEventListener("click", () => this.search());
      } else if (!this.storage.settings.get().tmdbApiKey)
        this.results.createDiv({
          cls: "mv-find-feedback",
          text: t("board.missingSearchKey"),
        });
      else if (!this.online.length)
        this.results.createDiv({
          cls: "mv-find-feedback",
          text: t("board.noOnlineMatches"),
        });
      for (const item of this.online) this.renderRow({ online: item });
    }
    if (selected) {
      const index = this.rows.findIndex(
        (row) => rowKey(row) === rowKey(selected),
      );
      if (index >= 0) this.active = index;
    }
    this.active = Math.max(0, Math.min(this.active, this.rows.length - 1));
    this.highlight(false);
  }

  private renderRow(row: SearchRow): void {
    const index = this.rows.length;
    this.rows.push(row);
    const item = "library" in row ? row.library : row.online;
    const element = this.results.createDiv({ cls: "mv-find-row" });
    this.rowElements.push(element);
    const main = element.createEl("button", {
      cls: "mv-find-row-main",
      attr: {
        type: "button",
        "aria-label":
          "library" in row
            ? t("board.locateTitle", { title: item.title })
            : t("board.addTitle", { title: item.title }),
      },
    });
    const poster = main.createDiv({ cls: "mv-find-poster" });
    if ("library" in row) renderPoster(poster, row.library);
    else {
      const url = tmdbImageUrl(row.online.posterPath, "w200");
      if (url)
        poster.createEl("img", {
          attr: { src: url, alt: "", loading: "lazy" },
        });
      else setIcon(poster, "film");
    }
    const text = main.createDiv({ cls: "mv-find-text" });
    text.createDiv({ cls: "mv-find-title", text: item.title });
    const kind =
      "library" in row
        ? row.library.type === MediaType.Movie
          ? t("mediaType.movie")
          : row.library.tags.includes("anime")
            ? t("mediaType.anime")
            : t("mediaType.tv")
        : row.online.mediaKind === "movie"
          ? t("mediaType.movie")
          : t("mediaType.tv");
    text.createDiv({
      cls: "mv-find-meta",
      text: [item.year, kind].filter(Boolean).join(" · "),
    });
    main.addEventListener("click", () => this.choose(row));
    main.addEventListener("focus", () => {
      this.active = index;
      this.highlight(false);
    });
    const side = element.createDiv({ cls: "mv-find-side" });
    if ("library" in row) {
      const status = this.options.status(row.library);
      const label =
        BOARD_COLUMNS.find((column) => column.status === status)?.label ??
        status;
      side.createSpan({
        cls: `mv-find-badge mv-find-status-${status}`,
        text: label,
      });
      if (this.target !== status)
        this.action(
          side,
          "arrow-right",
          t("board.move"),
          t("board.moveSelected", { title: item.title }),
          () => {
            this.close();
            this.options.move(row.library, this.target);
          },
        );
      else
        this.action(
          side,
          "locate-fixed",
          t("board.locate"),
          t("board.locateOnBoard", { title: item.title }),
          () => this.choose(row),
        );
    } else
      this.action(
        side,
        "plus",
        t("common.add"),
        t("board.addSelected", { title: item.title }),
        () => this.choose(row),
      );
  }

  private action(
    parent: HTMLElement,
    icon: string,
    text: string,
    label: string,
    callback: () => void,
  ): void {
    const button = parent.createEl("button", {
      cls: "mv-find-action",
      attr: { type: "button", title: label, "aria-label": label },
    });
    setIcon(button.createSpan(), icon);
    button.createSpan({ text });
    button.addEventListener("click", callback);
  }

  private highlight(scroll: boolean): void {
    this.rowElements.forEach((row, index) =>
      row.toggleClass("is-active", index === this.active),
    );
    if (scroll)
      this.rowElements[this.active]?.scrollIntoView({ block: "nearest" });
  }

  private choose(row: SearchRow): void {
    this.close();
    if ("library" in row) this.options.locate(row.library);
    else this.options.add(row.online, this.target);
  }
}

function rowKey(row: SearchRow): string {
  return "library" in row
    ? `local:${row.library.id}`
    : `${row.online.mediaKind}:${row.online.tmdbId}`;
}

function boardSearchScoreForResult(
  item: TMDBSearchResult,
  query: ReturnType<typeof parseBoardQuery>,
): number {
  // The same ranking used by the result list determines whether a broader fallback is needed.
  return boardSearchScore(
    makeBoardSearchDocument(item.title, item.originalTitle, item.year),
    query,
  );
}
