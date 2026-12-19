import {
  ItemView,
  Menu,
  Notice,
  Scope,
  setIcon,
  WorkspaceLeaf,
} from "obsidian";
import type MediaVaultPlugin from "../../main";
import { VIEW_TYPE_BOARD } from "../../constants";
import type { MediaItem } from "../../models/media";
import { MediaStatus, MediaType } from "../../types/enums";
import {
  BOARD_COLUMNS,
  boardStatus,
  moveBoardMedia,
  rateBoardMedia,
  type BoardStatus,
} from "../../services/board-status-service";
import { deleteMedia } from "../../services/media-delete-service";
import { generateMediaNote } from "../../services/note-generator/media-note-generator";
import { renderPoster } from "../components/media-render";
import { BoardFindModal } from "../modals/board-find-modal";
import {
  boardSearchScore,
  mediaSearchDocument,
  parseBoardQuery,
} from "../../services/board-search";
import { addMediaFromTMDB } from "../../services/media-import";
import type { TMDBSearchResult } from "../../types/tmdb";
import { confirmDialog } from "../modals/confirm-modal";
import { RecommendationsModal } from "../modals/recommendations-modal";
import { todayIsoDate } from "../../utils/date-utils";
import { i18n, t } from "../../i18n";
import { journalEvent } from "../../services/operation-log";

type Filter = "all" | MediaType.Movie | MediaType.TVShow;
type Sort = "recent" | "title" | "rating" | "year";
type BoardLane = {
  element: HTMLElement;
  stack: HTMLElement;
  count: HTMLElement;
  empty: HTMLElement;
  emptyLabel: HTMLElement;
};
type BoardCard = { element: HTMLElement; signature: string };
type PendingMove = { status: BoardStatus; at: string };

export class BoardView extends ItemView {
  private root!: HTMLElement;
  private columnsEl!: HTMLElement;
  private totalsEl!: HTMLElement;
  private filterInput!: HTMLInputElement;
  private filterCount!: HTMLElement;
  private clearSearch!: HTMLButtonElement;
  private search = "";
  private filter: Filter = "all";
  private sort: Sort = "recent";
  private media: MediaItem[] = [];
  private dragId: string | null = null;
  private cancelDrag?: () => void;
  private suppressClickUntil = 0;
  private busy = false;
  private closed = false;
  private refreshId = 0;
  private showInactive = false;
  private lanes = new Map<BoardStatus, BoardLane>();
  private cards = new Map<string, BoardCard>();
  private pendingMoves = new Map<string, PendingMove>();
  private moveQueue: Promise<void> = Promise.resolve();

  constructor(
    leaf: WorkspaceLeaf,
    private plugin: MediaVaultPlugin,
  ) {
    super(leaf);
    this.scope = new Scope(this.app.scope);
    this.scope.register(["Mod"], "k", () => {
      this.addTitle(MediaStatus.PlanToWatch, this.search);
      return false;
    });
  }
  getViewType(): string {
    return VIEW_TYPE_BOARD;
  }
  getDisplayText(): string {
    return t("board.title");
  }
  getIcon(): string {
    return "clapperboard";
  }

  async onOpen(): Promise<void> {
    this.closed = false;
    this.lanes.clear();
    this.cards.clear();
    this.contentEl.empty();
    this.contentEl.addClass("mv-board-content");
    this.root = this.contentEl.createDiv({ cls: "mv-board" });
    const header = this.root.createDiv({ cls: "mv-board-header" });
    const intro = header.createDiv({ cls: "mv-board-heading" });
    intro.createEl("h1", { text: t("board.watchlist") });
    this.totalsEl = intro.createDiv({ cls: "mv-board-totals" });
    const actions = header.createDiv({ cls: "mv-board-actions" });
    this.button(actions, "sparkles", t("board.recommendations"), () =>
      this.recommendations(),
    );
    this.button(
      actions,
      "calendar-days",
      t("board.upcoming"),
      () => void this.plugin.activateWatchNextView(),
    );
    this.button(
      actions,
      "chart-no-axes-column",
      t("board.stats"),
      () => void this.plugin.activateAnalyticsView(),
    );
    this.button(
      actions,
      "library",
      t("nav.library"),
      () => void this.plugin.activateLibraryView(),
    );
    this.button(
      actions,
      "search",
      t("board.findAdd"),
      () => this.addTitle(MediaStatus.PlanToWatch, this.search),
      "mv-board-primary",
    );

    const toolbar = this.root.createDiv({ cls: "mv-board-toolbar" });
    const search = toolbar.createDiv({ cls: "mv-board-search" });
    setIcon(search.createSpan({ cls: "mv-board-search-icon" }), "search");
    this.filterInput = search.createEl("input", {
      type: "search",
      placeholder: t("board.filterPlaceholder"),
      attr: { "aria-label": t("board.searchBoard"), autocomplete: "off" },
    });
    this.filterInput.value = this.search;
    this.clearSearch = this.button(
      search,
      "x",
      t("board.clearSearch"),
      () => {
        this.setSearch("");
        this.filterInput.focus();
      },
      "mv-board-icon-only mv-board-clear-search",
    );
    this.filterCount = search.createSpan({ cls: "mv-board-filter-count" });
    this.filterInput.addEventListener("input", () => {
      this.search = this.filterInput.value;
      this.renderColumns();
    });
    this.filterInput.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        this.setSearch("");
      }
      if (event.key === "Enter") {
        event.preventDefault();
        this.addTitle(MediaStatus.PlanToWatch, this.search);
      }
    });
    this.button(
      toolbar,
      "search",
      t("board.searchTmdb"),
      () => this.addTitle(MediaStatus.PlanToWatch, this.search),
      "mv-board-online-search",
    );
    const filters = toolbar.createDiv({ cls: "mv-board-filters" });
    for (const [value, label] of [
      ["all", t("common.all")],
      [MediaType.Movie, t("library.filterMovies")],
      [MediaType.TVShow, t("board.tvAnime")],
    ] as const) {
      const btn = filters.createEl("button", {
        text: label,
        cls: value === this.filter ? "is-selected" : "",
      });
      btn.setAttribute("aria-pressed", String(value === this.filter));
      btn.addEventListener("click", () => {
        this.filter = value;
        Array.from(filters.children).forEach((child) => {
          child.classList.toggle("is-selected", child === btn);
          child.setAttribute("aria-pressed", String(child === btn));
        });
        this.renderColumns();
      });
    }
    const sort = toolbar.createEl("select", {
      cls: "mv-board-sort",
      attr: { "aria-label": t("board.sortTitles") },
    });
    for (const [value, label] of [
      ["recent", t("board.recentlyUpdated")],
      ["title", t("board.titleSort")],
      ["rating", t("board.highestRated")],
      ["year", t("board.latestRelease")],
    ])
      sort.createEl("option", { value, text: label });
    sort.value = this.sort;
    sort.addEventListener("change", () => {
      this.sort = sort.value as Sort;
      this.renderColumns();
    });
    this.button(
      toolbar,
      "archive",
      t("board.inactive"),
      () => {
        this.showInactive = !this.showInactive;
        this.renderColumns();
      },
      "mv-board-inactive-toggle",
    );
    this.columnsEl = this.root.createDiv({ cls: "mv-board-columns" });
    await this.refresh();
  }

  async onClose(): Promise<void> {
    this.closed = true;
    this.cancelDrag?.();
    this.dragId = null;
    this.contentEl.removeClass("mv-board-content");
    this.contentEl.empty();
  }

  async refresh(): Promise<void> {
    const id = ++this.refreshId;
    const media = await this.plugin.storage.media.getAll();
    if (this.closed || id !== this.refreshId || !this.columnsEl) return;
    this.media = media;
    if (!this.dragId) this.renderColumns();
  }

  private button(
    parent: HTMLElement,
    icon: string,
    label: string,
    action: () => void,
    cls = "",
  ): HTMLButtonElement {
    const btn = parent.createEl("button", {
      cls: `mv-board-button ${cls}`,
      attr: { type: "button", "aria-label": label, title: label },
    });
    setIcon(btn.createSpan({ cls: "mv-board-button-icon" }), icon);
    btn.createSpan({ text: label, cls: "mv-board-button-label" });
    btn.addEventListener("click", action);
    return btn;
  }

  private currentMedia(id: string): MediaItem | undefined {
    return this.media.find((item) => item.id === id);
  }

  private effectiveStatus(media: MediaItem): BoardStatus {
    return this.pendingMoves.get(media.id)?.status ?? boardStatus(media);
  }

  private activity(media: MediaItem): string {
    return (
      this.pendingMoves.get(media.id)?.at ??
      media.lastActivityAt ??
      media.updatedAt
    );
  }

  private createLane(column: (typeof BOARD_COLUMNS)[number]): BoardLane {
    const element = this.columnsEl.createDiv({
      cls: `mv-board-column mv-board-${column.color}`,
      attr: { "data-status": column.status, "aria-label": column.label },
    });
    const heading = element.createDiv({ cls: "mv-board-column-heading" });
    setIcon(heading.createSpan({ cls: "mv-board-column-icon" }), column.icon);
    heading.createEl("h2", { text: column.label });
    const count = heading.createSpan({ cls: "mv-board-count" });
    this.button(
      heading,
      "plus",
      t("board.addToColumn", { column: column.label }),
      () => this.addTitle(column.status),
      "mv-board-icon-only",
    );
    const stack = element.createDiv({ cls: "mv-board-stack" });
    const empty = stack.createDiv({ cls: "mv-board-empty" });
    setIcon(empty.createSpan(), column.icon);
    const emptyLabel = empty.createSpan();
    return { element, stack, count, empty, emptyLabel };
  }

  private renderColumns(): void {
    if (!this.columnsEl || this.closed || this.dragId) return;
    const query = parseBoardQuery(this.search);
    const watched = this.media.filter(
      (m) => this.effectiveStatus(m) === MediaStatus.Completed,
    ).length;
    const totals = t("board.total", { titles: this.media.length, watched });
    if (this.totalsEl.textContent !== totals) this.totalsEl.setText(totals);
    const available = new Set(this.media.map((item) => item.id));
    for (const [id, card] of this.cards) {
      if (!available.has(id)) {
        card.element.remove();
        this.cards.delete(id);
      }
    }
    const scores = new Map<string, number>();
    const cards = this.media.filter((media) => {
      if (this.filter !== "all" && media.type !== this.filter) return false;
      if (!query.text) return true;
      const score = boardSearchScore(mediaSearchDocument(media), query);
      scores.set(media.id, score);
      return score > 0;
    });
    if (this.filterCount)
      this.filterCount.setText(
        query.text ? i18n.tPlural("board.matchCount", cards.length) : "",
      );
    if (this.clearSearch)
      this.clearSearch.toggleClass("is-hidden", !this.search);
    const onlineSearch = this.root.querySelector<HTMLElement>(
      ".mv-board-online-search",
    );
    onlineSearch?.toggleClass("is-hidden", !query.text);
    cards.sort((a, b) => {
      const relevance = (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0);
      if (relevance) return relevance;
      if (this.sort === "title") return a.title.localeCompare(b.title);
      if (this.sort === "rating")
        return (
          (b.averageRating ?? -1) - (a.averageRating ?? -1) ||
          a.title.localeCompare(b.title)
        );
      if (this.sort === "year")
        return (b.year ?? 0) - (a.year ?? 0) || a.title.localeCompare(b.title);
      return (
        this.activity(b).localeCompare(this.activity(a)) ||
        a.title.localeCompare(b.title)
      );
    });
    const visible = new Set(cards.map((item) => item.id));
    for (const [id, card] of this.cards)
      if (!visible.has(id)) card.element.remove();
    const byStatus = new Map<BoardStatus, MediaItem[]>();
    for (const item of cards) {
      const status = this.effectiveStatus(item);
      const bucket = byStatus.get(status);
      if (bucket) bucket.push(item);
      else byStatus.set(status, [item]);
    }
    let previousLane: HTMLElement | null = null;
    for (const column of BOARD_COLUMNS) {
      const items = byStatus.get(column.status) ?? [];
      let lane = this.lanes.get(column.status);
      if (
        (column.status === MediaStatus.OnHold ||
          column.status === MediaStatus.Dropped) &&
        !this.showInactive &&
        !this.media.some((m) => this.effectiveStatus(m) === column.status)
      ) {
        lane?.element.remove();
        continue;
      }
      if (!lane) {
        lane = this.createLane(column);
        this.lanes.set(column.status, lane);
      }
      const next: Element | null = previousLane
        ? previousLane.nextElementSibling
        : this.columnsEl.firstElementChild;
      if (next !== lane.element)
        this.columnsEl.insertBefore(lane.element, next);
      previousLane = lane.element;
      if (lane.count.textContent !== String(items.length))
        lane.count.setText(String(items.length));
      lane.empty.toggleClass("is-hidden", items.length > 0);
      const emptyText = query.text ? t("board.noMatches") : t("board.dropHere");
      if (lane.emptyLabel.textContent !== emptyText)
        lane.emptyLabel.setText(emptyText);
      let previousCard: HTMLElement = lane.empty;
      for (const item of items) {
        const entry = this.cardFor(item);
        const nextCard = previousCard.nextElementSibling;
        if (nextCard !== entry.element)
          lane.stack.insertBefore(entry.element, nextCard);
        previousCard = entry.element;
      }
      // Entries belonging to another lane are moved there as that lane is processed.
      // Remove stale entries only after establishing this lane's desired order.
      const desired = new Set(items.map((item) => item.id));
      for (const node of Array.from(lane.stack.children)) {
        if (
          node.instanceOf(HTMLElement) &&
          node.dataset.mediaId &&
          !desired.has(node.dataset.mediaId)
        )
          node.remove();
      }
    }
  }

  private cardFor(media: MediaItem): BoardCard {
    const signature = JSON.stringify([
      media.title,
      media.type,
      media.tags.includes("anime"),
      media.posterPath,
      media.year,
      media.runtime,
      media.genres[0],
      media.releaseDate,
      media.averageRating,
      media.watchCount > 0 ||
        this.effectiveStatus(media) === MediaStatus.Completed,
    ]);
    const cached = this.cards.get(media.id);
    if (cached?.signature === signature) return cached;
    cached?.element.remove();
    const entry = { element: this.card(media), signature };
    this.cards.set(media.id, entry);
    return entry;
  }

  private card(media: MediaItem): HTMLElement {
    const card = createDiv({
      cls: "mv-board-card",
      attr: { "data-media-id": media.id },
    });
    card.addEventListener("pointerdown", (event) =>
      this.startDrag(event, card, this.currentMedia(media.id) ?? media),
    );
    const poster = card.createDiv({ cls: "mv-board-poster" });
    renderPoster(poster, media);
    const img = poster.querySelector("img");
    if (img) img.draggable = false;
    const info = card.createDiv({ cls: "mv-board-card-info" });
    const title = info.createEl("button", {
      cls: "mv-board-card-title",
      text: media.title,
      attr: { title: media.title, type: "button" },
    });
    title.addEventListener("click", () => {
      if (performance.now() >= this.suppressClickUntil)
        this.plugin.openMediaDetail(
          this.currentMedia(media.id) ?? media,
          undefined,
          undefined,
          () => void this.refresh(),
        );
    });
    const type =
      media.type === MediaType.Movie
        ? t("mediaType.movie")
        : media.tags.includes("anime")
          ? t("mediaType.anime")
          : t("mediaType.tv");
    info.createDiv({
      cls: "mv-board-card-meta",
      text: [
        media.year,
        type,
        media.type === MediaType.Movie && media.runtime
          ? `${media.runtime}m`
          : null,
      ]
        .filter(Boolean)
        .join(" · "),
    });
    const bottom = info.createDiv({ cls: "mv-board-card-bottom" });
    if (media.releaseDate && media.releaseDate > todayIsoDate())
      bottom.createSpan({ cls: "mv-board-release", text: media.releaseDate });
    else if (
      media.watchCount > 0 ||
      this.effectiveStatus(media) === MediaStatus.Completed
    ) {
      const rating = this.button(
        bottom,
        "star",
        media.averageRating === null
          ? t("board.rate")
          : `${Number(media.averageRating.toFixed(1))}/10`,
        () => this.ratingMenu(this.currentMedia(media.id) ?? media, rating),
        "mv-board-rating",
      );
      rating.setAttribute(
        "aria-label",
        t("board.rateTitle", { title: media.title }),
      );
    } else if (media.genres.length)
      bottom.createSpan({ cls: "mv-board-genre", text: media.genres[0] });
    const controls = card.createDiv({ cls: "mv-board-card-controls" });
    const menu = this.button(
      controls,
      "ellipsis",
      t("board.actionsFor", { title: media.title }),
      () => this.cardMenu(this.currentMedia(media.id) ?? media, menu),
      "mv-board-icon-only",
    );
    this.button(
      card,
      "trash-2",
      t("board.removeTitle", { title: media.title }),
      () => void this.remove(this.currentMedia(media.id) ?? media),
      "mv-board-icon-only mv-board-remove",
    );
    return card;
  }

  private startDrag(
    event: PointerEvent,
    card: HTMLElement,
    media: MediaItem,
  ): void {
    if (this.busy || event.button !== 0 || !event.isPrimary) return;
    if (
      event.target instanceof Element &&
      event.target.closest("button:not(.mv-board-card-title)")
    )
      return;
    this.cancelDrag?.();
    const doc = card.ownerDocument;
    const win = doc.defaultView ?? window;
    const pointer = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    let x = startX;
    let y = startY;
    let frame = 0;
    let ghost: HTMLElement | null = null;
    let lane: BoardLane | null = null;
    let boardRect: DOMRect;
    let laneRects: { lane: BoardLane; rect: DOMRect; stackRect: DOMRect }[] =
      [];
    let cachedScroll = 0;
    const measure = () => {
      boardRect = this.columnsEl.getBoundingClientRect();
      cachedScroll = this.columnsEl.scrollLeft;
      laneRects = [...this.lanes.values()]
        .filter((entry) => entry.element.isConnected)
        .map((entry) => ({
          lane: entry,
          rect: entry.element.getBoundingClientRect(),
          stackRect: entry.stack.getBoundingClientRect(),
        }));
    };
    const locate = () => {
      // Account for horizontal scrolling without forcing a new layout on each pointer event.
      const offset = this.columnsEl.scrollLeft - cachedScroll;
      const hit =
        x >= boardRect.left &&
        x <= boardRect.right &&
        y >= boardRect.top &&
        y <= boardRect.bottom
          ? laneRects.find(
              ({ rect }) =>
                x + offset >= rect.left &&
                x + offset <= rect.right &&
                y >= rect.top &&
                y <= rect.bottom,
            )
          : undefined;
      const next = hit?.lane ?? null;
      if (next !== lane) {
        lane?.element.removeClass("is-drop-target");
        lane = next;
        lane?.element.addClass("is-drop-target");
      }
      return hit;
    };
    const paint = () => {
      frame = 0;
      if (!ghost) return;
      ghost.style.transform = `translate3d(${x + 12}px, ${y + 12}px, 0)`;
      const hit = locate();
      const before = this.columnsEl.scrollLeft;
      if (x >= boardRect.left && x < boardRect.left + 44)
        this.columnsEl.scrollLeft -= 12;
      if (x <= boardRect.right && x > boardRect.right - 44)
        this.columnsEl.scrollLeft += 12;
      let scrolling = this.columnsEl.scrollLeft !== before;
      if (hit) {
        const stack = hit.lane.stack;
        const previous = stack.scrollTop;
        if (y > hit.stackRect.top && y < hit.stackRect.top + 40)
          stack.scrollTop -= 12;
        if (y < hit.stackRect.bottom && y > hit.stackRect.bottom - 40)
          stack.scrollTop += 12;
        scrolling ||= stack.scrollTop !== previous;
      }
      if (scrolling) frame = win.requestAnimationFrame(paint);
    };
    const cleanup = () => {
      if (frame) win.cancelAnimationFrame(frame);
      doc.removeEventListener("pointermove", move, true);
      doc.removeEventListener("pointerup", finish, true);
      doc.removeEventListener("pointercancel", cancel, true);
      win.removeEventListener("blur", cancel);
      if (card.hasPointerCapture(pointer)) card.releasePointerCapture(pointer);
      ghost?.remove();
      lane?.element.removeClass("is-drop-target");
      card.removeClass("is-dragging");
      this.dragId = null;
      this.cancelDrag = undefined;
    };
    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointer) return;
      x = next.clientX;
      y = next.clientY;
      if (!ghost) {
        if (Math.hypot(x - startX, y - startY) < 7) return;
        this.dragId = media.id;
        measure();
        const width = card.getBoundingClientRect().width;
        ghost = card.cloneNode(true) as HTMLElement;
        ghost.addClass("mv-board-drag-preview");
        ghost.style.width = `${width}px`;
        ghost.style.transform = `translate3d(${x + 12}px, ${y + 12}px, 0)`;
        ghost.setAttribute("aria-hidden", "true");
        doc.body.appendChild(ghost);
        card.addClass("is-dragging");
        try {
          card.setPointerCapture(pointer);
        } catch {
          /* The document listeners still receive the drag. */
        }
      }
      next.preventDefault();
      next.stopPropagation();
      if (!frame) frame = win.requestAnimationFrame(paint);
    };
    const finish = (next: PointerEvent) => {
      if (next.pointerId !== pointer) return;
      if (ghost) {
        next.preventDefault();
        next.stopPropagation();
        this.suppressClickUntil = performance.now() + 300;
        x = next.clientX;
        y = next.clientY;
        const status = locate()?.lane.element.dataset.status as
          | BoardStatus
          | undefined;
        cleanup();
        if (status && BOARD_COLUMNS.some((column) => column.status === status))
          void this.move(media.id, status);
      } else cleanup();
    };
    const cancel = () => cleanup();
    this.cancelDrag = cleanup;
    doc.addEventListener("pointermove", move, {
      capture: true,
      passive: false,
    });
    doc.addEventListener("pointerup", finish, true);
    doc.addEventListener("pointercancel", cancel, true);
    win.addEventListener("blur", cancel);
  }

  private menuAt(menu: Menu, button: HTMLElement): void {
    const rect = button.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom });
  }

  private cardMenu(media: MediaItem, button: HTMLElement): void {
    const menu = new Menu();
    menu.addItem((item) =>
      item
        .setTitle(t("board.openDetails"))
        .setIcon("info")
        .onClick(() =>
          this.plugin.openMediaDetail(
            media,
            undefined,
            undefined,
            () => void this.refresh(),
          ),
        ),
    );
    menu.addSeparator();
    for (const column of BOARD_COLUMNS) {
      if (this.effectiveStatus(media) === column.status) continue;
      menu.addItem((item) =>
        item
          .setTitle(t("board.moveTo", { column: column.label }))
          .setIcon(column.icon)
          .onClick(() => void this.move(media.id, column.status)),
      );
    }
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle(t("board.removeFromLibrary"))
        .setIcon("trash-2")
        .onClick(() => void this.remove(media)),
    );
    this.menuAt(menu, button);
  }

  private ratingMenu(media: MediaItem, button: HTMLElement): void {
    const menu = new Menu();
    for (let score = 10; score >= 1; score--) {
      menu.addItem((item) =>
        item
          .setTitle(`${score}/10`)
          .setChecked(media.averageRating === score)
          .onClick(
            () =>
              void this.mutate(async () => {
                const current = await this.plugin.storage.media.findById(
                  media.id,
                );
                if (!current) return;
                await rateBoardMedia(this.plugin.storage, current, score);
                await this.syncNote(current.id);
              }),
          ),
      );
    }
    menu.addSeparator();
    menu.addItem((item) =>
      item.setTitle(t("board.clearRating")).onClick(
        () =>
          void this.mutate(async () => {
            const current = await this.plugin.storage.media.findById(media.id);
            if (!current) return;
            await rateBoardMedia(this.plugin.storage, current, null);
            await this.syncNote(current.id);
          }),
      ),
    );
    this.menuAt(menu, button);
  }

  private setSearch(query: string): void {
    this.search = query;
    this.filterInput.value = query;
    this.renderColumns();
  }

  private locateTitle(media: MediaItem): void {
    this.filter = "all";
    this.root
      .querySelectorAll<HTMLButtonElement>(".mv-board-filters button")
      .forEach((btn, index) => {
        btn.toggleClass("is-selected", index === 0);
        btn.setAttribute("aria-pressed", String(index === 0));
      });
    this.setSearch(media.title);
    window.requestAnimationFrame(() => {
      const card = this.cards.get(media.id)?.element;
      if (!card?.isConnected) return;
      card.scrollIntoView({ block: "nearest", inline: "nearest" });
      card.addClass("mv-board-located");
      window.setTimeout(() => card.removeClass("mv-board-located"), 1200);
    });
  }

  private addTitle(target: BoardStatus, query = ""): void {
    if (this.busy) return;
    new BoardFindModal(this.app, this.plugin.storage, this.plugin.tmdb, {
      query,
      target,
      status: (media) => this.effectiveStatus(media),
      locate: (media) => this.locateTitle(media),
      move: (media, status) => {
        this.locateTitle(media);
        void this.move(media.id, status);
      },
      add: (result, status) => void this.addSearchResult(result, status),
    }).open();
  }

  private async addSearchResult(
    result: TMDBSearchResult,
    target: BoardStatus,
  ): Promise<void> {
    let selected: MediaItem | undefined;
    await this.mutate(async () => {
      const { mediaItem, alreadyExisted } = await addMediaFromTMDB(
        this.plugin.storage,
        this.plugin.tmdb,
        result.tmdbId,
        result.mediaKind,
      );
      selected = mediaItem;
      if (alreadyExisted) return;
      const destination =
        target === MediaStatus.PlanToWatch &&
        mediaItem.releaseDate &&
        mediaItem.releaseDate > todayIsoDate()
          ? MediaStatus.WaitingForNewSeason
          : target;
      await moveBoardMedia(
        this.plugin.storage,
        this.plugin.tmdb,
        mediaItem,
        destination,
      );
      await this.syncNote(mediaItem.id);
      new Notice(t("board.added", { title: mediaItem.title }));
    });
    if (selected && !this.closed) this.locateTitle(selected);
  }

  private recommendations(): void {
    if (!this.plugin.storage.settings.get().tmdbApiKey) {
      new Notice(t("board.missingKey"));
      return;
    }
    new RecommendationsModal(
      this.app,
      this.plugin.storage,
      this.plugin.tmdb,
      this.plugin,
    ).open();
  }

  private async move(id: string, status: BoardStatus): Promise<void> {
    const media = this.currentMedia(id);
    if (!media || this.effectiveStatus(media) === status) return;
    if (
      media.type === MediaType.TVShow &&
      status === MediaStatus.Completed &&
      !(await confirmDialog(
        this.app,
        t("board.markEpisodes", { title: media.title }),
        t("board.markWatched"),
      ))
    )
      return;
    const pending = { status, at: new Date().toISOString() };
    this.pendingMoves.set(id, pending);
    const renderStart = performance.now();
    this.renderColumns();
    journalEvent("board-drop-render", {
      ms: Math.round(performance.now() - renderStart),
    });
    // A drop immediately updates the board. Only persistence is queued, and
    // each queued transition is applied to the latest repository record.
    this.moveQueue = this.moveQueue
      .catch(() => undefined)
      .then(async () => {
        const storage = this.plugin.storage;
        const release = await storage.acquirePipelineWhenFree();
        try {
          const current = await storage.media.findById(id);
          if (current && boardStatus(current) !== status) {
            await moveBoardMedia(storage, this.plugin.tmdb, current, status);
            await this.syncNote(id);
          }
        } catch (error) {
          new Notice(
            t("board.moveError", {
              title: media.title,
              error: error instanceof Error ? error.message : String(error),
            }),
            6000,
          );
        } finally {
          release();
          if (this.pendingMoves.get(id) === pending)
            this.pendingMoves.delete(id);
          await this.refresh();
          if (this.pendingMoves.size === 0) {
            try {
              await storage.flushPending();
            } catch (error) {
              new Notice(
                t("board.saveError", {
                  error: error instanceof Error ? error.message : String(error),
                }),
                6000,
              );
            }
            this.plugin.refreshLibraryViews();
            this.plugin.refreshListViews();
          }
        }
      });
  }

  private async remove(media: MediaItem): Promise<void> {
    if (
      !(await confirmDialog(
        this.app,
        t("board.removeConfirm", { title: media.title }),
        t("board.removeButton"),
      ))
    )
      return;
    await this.mutate(async () => {
      await deleteMedia(this.app, this.plugin.storage, media.id);
      new Notice(t("board.removed", { title: media.title }));
    });
  }

  private async syncNote(id: string): Promise<void> {
    await this.plugin.storage.flushTouches();
    const media = await this.plugin.storage.media.findById(id);
    if (
      media &&
      (media.notePath || this.plugin.storage.settings.get().autoCreateNotes)
    )
      await generateMediaNote(this.app, this.plugin.storage, media);
  }

  private async mutate(action: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.root.addClass("is-busy");
    const release = await this.plugin.storage.acquirePipelineWhenFree();
    try {
      await action();
      await this.plugin.storage.flushPending();
    } catch (error) {
      new Notice(
        t("board.error", {
          error: error instanceof Error ? error.message : String(error),
        }),
        6000,
      );
    } finally {
      release();
      this.busy = false;
      this.root.removeClass("is-busy");
      this.plugin.refreshLibraryViews();
      this.plugin.refreshListViews();
      await this.refresh();
    }
  }
}
