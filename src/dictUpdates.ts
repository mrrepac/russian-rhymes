import { normalizePath, requestUrl } from "obsidian";
import type { DataAdapter } from "obsidian";
import { ungzip } from "pako";

interface DictFile { name: string; size: number }
interface Manifest { version: string; files: DictFile[] }
export interface UpdatePlan {
  dir: string;
  base: string;
  manifest: Manifest;
  changes: DictFile[];
  bytes: number;
  installed: boolean;
}

function parseManifest(text: string): Manifest {
  const data = JSON.parse(text) as { version?: unknown; files?: unknown };
  if (!Array.isArray(data?.files) || !data.files.length)
    throw new Error("Missing dictionary file list");
  const files: DictFile[] = [];
  const seen = new Set<string>();
  for (const row of data.files as Partial<DictFile>[]) {
    if (!row || typeof row.name !== "string" || !Number.isSafeInteger(row.size) || row.size <= 0 || seen.has(row.name))
      throw new Error("Invalid dictionary file");
    seen.add(row.name);
    files.push({ name: row.name, size: row.size });
  }
  const version = typeof data.version === "string" ? data.version : "";
  if (version && (!/^\d{4}-\d{2}-\d{2}$/.test(version) || new Date(version).toISOString().slice(0, 10) !== version))
    throw new Error("Invalid dictionary date");
  return { version, files };
}

const filePath = (dir: string, name: string) => normalizePath(dir + "/" + name);

export async function installedVersion(adapter: DataAdapter, dir: string) {
  const path = filePath(dir, "files.json");
  if (!await adapter.exists(path)) return "";
  try {
    return parseManifest(new TextDecoder().decode(await adapter.readBinary(path))).version;
  } catch {
    return "";
  }
}

export async function planUpdate(adapter: DataAdapter, dir: string, url: string, allowed: Set<string>): Promise<UpdatePlan> {
  const base = url.trim().replace(/\/+$/, "") + "/";
  if (!/^https?:\/\//i.test(base)) throw new Error("Invalid dictionary URL");
  const manifest = parseManifest((await requestUrl({ url: base + "files.json" })).text);
  const files = manifest.files.filter(f => allowed.has(f.name));
  if (manifest.version && files.length !== manifest.files.length)
    throw new Error("Unsupported dictionary files");
  if (manifest.version && !["words.txt.gz", "rhymes-v2.txt.gz"].every(n => files.some(f => f.name === n)))
    throw new Error("Incomplete dictionary manifest");
  if (!files.length) throw new Error("No supported dictionary files");
  const installed = await adapter.exists(filePath(dir, "words.txt.gz"));
  const local = installed ? await installedVersion(adapter, dir) : "";
  if (local && manifest.version && local > manifest.version)
    throw new Error("Refusing to downgrade the dictionary");
  const changes: DictFile[] = [];
  for (const f of files) {
    const stat = await adapter.stat(filePath(dir, f.name));
    if (!stat || stat.size !== f.size) changes.push(f);
  }
  // Блочный файл и его индекс зависят друг от друга даже при совпадении размеров.
  for (const stem of ["forms", "definitions", "senses", "pronunciation"]) {
    const pair = files.filter(f => f.name === stem + ".blk.gz" || f.name === stem + ".blkidx.gz");
    if (pair.some(f => changes.includes(f)))
      for (const f of pair) if (!changes.includes(f)) changes.push(f);
  }
  return { dir, base, manifest, changes, installed, bytes: changes.reduce((s, f) => s + f.size, 0) };
}

async function versionBytes(adapter: DataAdapter, plan: UpdatePlan) {
  const { version, files } = plan.manifest;
  if (!version) return;
  const path = filePath(plan.dir, "files.json");
  // В выбранной пользователем папке может находиться чужой files.json.
  if (await adapter.exists(path)) {
    const prior = parseManifest(new TextDecoder().decode(await adapter.readBinary(path)));
    if (!prior.files.some(f => f.name === "words.txt.gz"))
      throw new Error("Unrelated files.json in dictionary directory");
  }
  const total = files.reduce((sum, f) => sum + f.size, 0);
  return new TextEncoder().encode(JSON.stringify({ version, total, files })).buffer;
}

export async function rememberVersion(adapter: DataAdapter, plan: UpdatePlan) {
  const bytes = await versionBytes(adapter, plan);
  if (bytes) await adapter.writeBinary(filePath(plan.dir, "files.json"), bytes);
}

// Для уже работающей базы сначала проверяем все загрузки. Старые файлы
// сохраняются до завершения замены, включая запись версии.
export async function installUpdate(
  adapter: DataAdapter, plan: UpdatePlan,
  fetchFile: (url: string, size: number) => Promise<ArrayBuffer>,
  progress?: (done: number, total: number, name: string) => void
) {
  const { dir, base, manifest, changes, installed } = plan;
  const failed: string[] = [];
  const suffix = ".rr-" + Date.now();
  const staged: string[] = [], replaced: string[] = [], backups: string[] = [];
  const cleanup = async (path: string) => {
    try { if (await adapter.exists(path)) await adapter.remove(path); }
    catch (err) { console.warn("Russian Rhymes: cleanup", path, err); }
  };
  let done = 0;
  try {
    for (const f of manifest.files) {
      if (changes.includes(f)) {
        const path = filePath(dir, f.name);
        try {
          const buf = await fetchFile(base + f.name, f.size);
          if (buf.byteLength !== f.size || !ungzip(new Uint8Array(buf))?.length)
            throw new Error("Invalid dictionary download");
          if (installed) staged.push(path);
          await adapter.writeBinary(installed ? path + suffix : path, buf);
        } catch (err) {
          console.error("Russian Rhymes: download failed", f.name, err);
          failed.push(f.name);
        }
      }
      progress?.(++done, manifest.files.length, f.name);
    }
    if (!failed.length) {
      const bytes = await versionBytes(adapter, plan);
      if (bytes) {
        const path = filePath(dir, "files.json");
        if (installed) staged.push(path);
        await adapter.writeBinary(installed ? path + suffix : path, bytes);
      }
      for (const path of staged) {
        if (await adapter.exists(path)) {
          await adapter.rename(path, path + suffix + ".old");
          backups.push(path);
        }
        await adapter.rename(path + suffix, path);
        replaced.push(path);
      }
      for (const path of backups) await cleanup(path + suffix + ".old");
    }
  } catch (err) {
    for (const path of replaced) await cleanup(path);
    for (const path of backups) {
      try { await adapter.rename(path + suffix + ".old", path); }
      catch (error) { console.error("Russian Rhymes: restore failed", path, error); }
    }
    throw err;
  } finally {
    for (const path of staged) await cleanup(path + suffix);
  }
  return { total: manifest.files.length, failed };
}
