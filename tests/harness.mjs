/*
 * Заглушки Obsidian и файловой системы для тестов. Плагин собирается в tests/bundle.cjs
 * с external:"obsidian", поэтому модуль подменяется через кэш require — настоящего
 * приложения тут нет, а весь код словаря от него зависит только этими именами.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { El, Setting } from "./dom.mjs";

const require_ = createRequire(import.meta.url);

export const notices = [];

class Notice {
  constructor(message) {
    notices.push(String(message));
  }
  setMessage(m) {
    notices[notices.length - 1] = String(m);
  }
  hide() {}
}

class ItemView {
  constructor(leaf) {
    this.leaf = leaf;
    this.containerEl = new El("div");
    this.contentEl = this.containerEl.createDiv();
  }
  registerDomEvent() {}
  register() {}
  registerEvent() {}
}

class Plugin {
  constructor(app, manifest) {
    this.app = app;
    this.manifest = manifest;
    this.commands = [];
    this.data = null;
  }
  registerView() {}
  registerDomEvent() {}
  registerEvent() {}
  register() {}
  addRibbonIcon() {}
  addCommand(c) {
    this.commands.push(c);
  }
  addSettingTab() {}
  async loadData() {
    return this.data;
  }
  async saveData(d) {
    this.data = d;
  }
}

/**
 * Приложение постарше: декларативных настроек не знает вовсе, поэтому update() тут нет —
 * ровно то, из-за чего вкладка настроек на телефоне открывалась пустой.
 */
class LegacyPluginSettingTab {
  constructor(app, plugin) {
    this.app = app;
    this.plugin = plugin;
    this.containerEl = new El("div");
  }
}
class PluginSettingTab extends LegacyPluginSettingTab {
  update() {}
}

const obsidianStub = {
  normalizePath: (p) => p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, ""),
  requestUrl: async () => {
    throw new Error("requestUrl не подменён в этом тесте");
  },
  moment: { locale: () => "ru" },
  Platform: { isMobile: false },
  Notice,
  ItemView,
  Menu: class {
    addItem() {
      return this;
    }
    addSeparator() {
      return this;
    }
    showAtPosition() {}
  },
  setIcon: () => {},
  MarkdownView: class {},
  Plugin,
  PluginSettingTab,
  Setting,
  ToggleComponent: class {
    constructor(el) {
      this.toggleEl = el;
    }
    setValue() {
      return this;
    }
    setTooltip() {
      return this;
    }
    onChange() {
      return this;
    }
  },
  debounce: (fn) => {
    const d = (...a) => fn(...a);
    d.cancel = () => {};
    return d;
  },
};

const stubPath = require_.resolve("./bundle.cjs").replace("bundle.cjs", "obsidian-stub.cjs");
require_.cache[stubPath] = { id: stubPath, filename: stubPath, loaded: true, exports: obsidianStub };
const Module = require_("node:module");
const realResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === "obsidian") return stubPath;
  return realResolve.call(this, request, ...rest);
};

export const obsidian = obsidianStub;
export { El, Setting, LegacyPluginSettingTab };
export const bundle = require_("./bundle.cjs");
/*
 * Глобальные надстройки Obsidian над DOM: панель зовёт их у document/окна, а не только
 * у своих элементов. Заводим до первого создания вида, иначе activeDocument не найдётся.
 */
globalThis.activeDocument = {
  activeElement: null,
  body: new El("body"),
  createEl: (tag, opts) => new El(tag).createEl(tag, opts),
  execCommand: () => true,
  querySelectorAll: () => [],
};
globalThis.activeWindow = globalThis;
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
};
if (typeof globalThis.document === "undefined") globalThis.document = globalThis.activeDocument;

/** Адаптер хранилища поверх настоящей папки на диске (только чтение, если ro). */
export function diskAdapter(root, { ro = true } = {}) {
  const full = (p) => path.join(root, p);
  return {
    root,
    async exists(p) {
      return fs.existsSync(full(p));
    },
    async readBinary(p) {
      const b = fs.readFileSync(full(p));
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
    async stat(p) {
      if (!fs.existsSync(full(p))) return null;
      const st = fs.statSync(full(p));
      return { size: st.size, type: st.isDirectory() ? "folder" : "file" };
    },
    async list(p) {
      const dir = full(p);
      if (!fs.existsSync(dir)) return { files: [], folders: [] };
      const files = [];
      const folders = [];
      for (const e of fs.readdirSync(dir, { withFileTypes: true }))
        (e.isDirectory() ? folders : files).push(`${p}/${e.name}`);
      return { files, folders };
    },
    async mkdir(p) {
      if (ro) throw new Error("read-only adapter: mkdir " + p);
      fs.mkdirSync(full(p), { recursive: true });
    },
    async writeBinary(p, buf) {
      if (ro) throw new Error("read-only adapter: write " + p);
      fs.mkdirSync(path.dirname(full(p)), { recursive: true });
      fs.writeFileSync(full(p), Buffer.from(buf));
    },
    async remove(p) {
      if (ro) throw new Error("read-only adapter: remove " + p);
      // именно unlinkSync: в этой песочнице fs.rmSync на пути с кириллицей молча ничего
      // не делает (с force:true ошибку он ещё и глотает), и удаление выглядело бы рабочим
      try {
        fs.unlinkSync(full(p));
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    },
    getResourcePath(p) {
      return "file://" + full(p).replace(/\\/g, "/");
    },
  };
}

/** Приложение-заглушка вокруг адаптера. */
export function fakeApp(adapter) {
  return {
    vault: {
      adapter,
      getAbstractFileByPath: () => null,
      getAllLoadedFiles: () => [],
    },
    workspace: {
      getLeavesOfType: () => [],
      getActiveViewOfType: () => null,
      getMostRecentLeaf: () => null,
      getRightLeaf: () => null,
      on: () => ({}),
      onLayoutReady: (cb) => cb(),
      revealLeaf: async () => {},
    },
  };
}

/*
 * Range-чтение блочных шардов идёт через fetch по file://-адресу — в Node такого нет,
 * подменяем на чтение куска файла. Ровно та же семантика: сколько просили, столько и дали.
 */
export function installFileFetch() {
  globalThis.fetch = async (url, init) => {
    const p = decodeURIComponent(String(url).replace(/^file:\/\//, ""));
    const range = init && init.headers && init.headers.Range;
    const m = /bytes=(\d+)-(\d+)/.exec(range || "");
    const buf = fs.readFileSync(p);
    const slice = m ? buf.subarray(+m[1], +m[2] + 1) : buf;
    return {
      status: m ? 206 : 200,
      async arrayBuffer() {
        return slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
      },
    };
  };
}

export const gzipText = (s) => zlib.gzipSync(Buffer.from(s, "utf8"));

/* --- крошечный набор утверждений: внешних зависимостей у тестов нет --- */
let passed = 0;
const failures = [];
let current = "";

export function suite(name) {
  current = name;
}
export function ok(cond, msg) {
  if (cond) passed++;
  else failures.push(`${current} :: ${msg}`);
}
export function eq(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  ok(a === b, `${msg}: ожидалось ${b}, получено ${a}`);
}
export function report() {
  console.log(`\nутверждений пройдено: ${passed}, провалено: ${failures.length}`);
  for (const f of failures) console.log("  ✗ " + f);
  return failures.length === 0;
}
