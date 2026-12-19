import { describe, expect, it } from "vitest";
import type { Plugin } from "obsidian";
import { StorageAdapter } from "../src/services/storage/storage-adapter";
import { MediaRepository } from "../src/services/storage/media-repository";
import { SettingsRepository } from "../src/services/storage/settings-repository";
import { MediaStatus, MediaType } from "../src/types/enums";

function fakeFilesystem() {
  const files = new Map<string, string>();
  const dirs = new Set<string>();
  const writes: string[] = [];
  let beforeWrite: ((path: string) => Promise<void>) | undefined;
  const disk = {
    exists: async (path: string) => files.has(path) || dirs.has(path),
    mkdir: async (path: string) => {
      dirs.add(path);
    },
    read: async (path: string) => files.get(path) ?? "",
    write: async (path: string, text: string) => {
      await beforeWrite?.(path);
      writes.push(path);
      files.set(path, text);
    },
    stat: async (path: string) =>
      files.has(path)
        ? {
            size: new TextEncoder().encode(files.get(path)!).byteLength,
            type: "file",
          }
        : null,
    remove: async (path: string) => {
      files.delete(path);
    },
    rename: async (source: string, target: string) => {
      files.set(target, files.get(source)!);
      files.delete(source);
    },
  };
  const plugin = {
    manifest: { id: "test", dir: "test" },
    app: { vault: { adapter: disk } },
    loadData: async () => null,
  } as unknown as Plugin;
  return {
    plugin,
    writes,
    files,
    intercept: (fn?: (path: string) => Promise<void>) => {
      beforeWrite = fn;
    },
  };
}

async function setup() {
  const fs = fakeFilesystem();
  const adapter = new StorageAdapter(fs.plugin);
  await adapter.initialize();
  const media = new MediaRepository(adapter);
  const settings = new SettingsRepository(adapter);
  const item = await media.create({
    tmdbId: 1,
    type: MediaType.Movie,
    title: "映画 🎬",
  });
  await adapter.flush();
  fs.writes.length = 0;
  return { fs, adapter, media, settings, item };
}

describe("targeted storage saves", () => {
  it("saves settings without serializing or writing the media collection", async () => {
    const { fs, adapter, settings } = await setup();
    const update = settings.update({ autoCreateNotes: true });
    await adapter.flush();
    await update;
    expect(fs.writes).toEqual(["test/storage/settings.json.tmp"]);
    await adapter.flush();
    expect(fs.writes).toHaveLength(1);
  });
  it("persists a changed movie and keeps a newer update made during a write", async () => {
    const { fs, adapter, media, item } = await setup();
    let unblock!: () => void;
    let entered!: () => void;
    const wait = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    fs.intercept(async (path) => {
      if (path.endsWith("media.json.tmp")) {
        entered();
        await wait;
      }
    });
    await media.update(item.id, { status: MediaStatus.WatchLater });
    const first = adapter.flush();
    await started;
    await media.update(item.id, { status: MediaStatus.Completed });
    const second = adapter.flush();
    unblock();
    await Promise.all([first, second]);
    const saved = JSON.parse(fs.files.get("test/storage/media.json")!);
    expect(saved.media[0].status).toBe(MediaStatus.Completed);
    expect(saved.media[0].title).toBe("映画 🎬");
    expect(fs.writes).toEqual([
      "test/storage/media.json.tmp",
      "test/storage/media.json.tmp",
    ]);
  });
  it("keeps dirty media after a failed save so the next flush can retry", async () => {
    const { fs, adapter, media, item } = await setup();
    fs.intercept(async (path) => {
      if (path.endsWith("media.json.tmp")) throw new Error("disk error");
    });
    await media.update(item.id, { status: MediaStatus.Completed });
    await expect(adapter.flush()).rejects.toThrow("disk error");
    fs.intercept();
    await adapter.flush();
    expect(
      JSON.parse(fs.files.get("test/storage/media.json")!).media[0].status,
    ).toBe(MediaStatus.Completed);
  });
});
