import { MarkdownView, Notice, Plugin, PluginSettingTab, Setting, ToggleComponent, debounce, setIcon } from "obsidian";
import type { App, Debouncer, Editor, PluginManifest, SettingControl, SettingDefinition, SettingDefinitionGroup, SettingDefinitionItem, SettingGroup, TAbstractFile, TFolder, WorkspaceLeaf } from "obsidian";
import type { DictKind, LocalDict } from "./dict";
import { RhymeDict } from "./dict";
import { rememberVersion } from "./dictUpdates";
import type { UpdatePlan } from "./dictUpdates";
import { t } from "./i18n";
import { markStress } from "./phonetics";
import { isSpeakerLine } from "./partner";
import { RhymesView, STARTUP_KEYS, VIEW_TYPE_RHYMES, renderShardList, shardTitle } from "./view";
import { convertDsl } from "./dsl";

/** Настройки плагина, как они лежат в data.json. */
export interface RhymesSettings {
  doubleCopyMs: number; // 0 = выключено
  /** Видимые лексические слои: [базовая, частотная, обычная, редкая]. */
  lexShow: boolean[];
  /** База URL для скачивания словаря из релиза. */
  dictUrl: string;
  dictUpdates: "manual" | "notify" | "auto";
  /** Панель сама показывает рифмы к последнему слову строки, где стоит курсор. */
  followCursor: boolean;
  filterSyl: number;
  /** Клаузула: 0 все, 1 мужская, 2 женская, 3 дактилическая, 4 гипердактилическая. */
  filterClaus: number;
  filterPos: string;
  filterStyle: number;
  filterGrammar: number;
  filterKind: string;
  filterMood: string;
  filterSem: string;
  filterSemantic: boolean;
  localDictDir: string;
  hideDictDir: boolean;
  startupLoad: string;
  mainDictDir: string;
  // из старых версий: читаются один раз при загрузке и удаляются
  showRare?: boolean;
  pageSize?: number;
  genUnlocked?: boolean;
}
/** Содержимое data.json целиком. Всё необязательно: файл переживает версии и правки руками. */
interface PersistedData {
  settings?: Partial<RhymesSettings>;
  userStress?: Record<string, number>;
  localDicts?: LocalDict[];
}

const DEFAULT_SETTINGS: RhymesSettings = {
  dictUpdates: "notify",
  doubleCopyMs: 400,
  lexShow: [true, true, true, false],
  dictUrl: "https://github.com/mrrepac/russian-rhymes/releases/download/dict/",
  followCursor: false,
  filterSyl: 0,
  filterClaus: 0,
  filterPos: "",
  filterStyle: 0,
  filterGrammar: 0,
  filterKind: "all",
  filterMood: "",
  filterSem: "",
  filterSemantic: false,
  localDictDir: "Словари рифм",
  hideDictDir: true,
  startupLoad: "rhymes",
  // пусто — словарь остаётся в папке плагина, как раньше; переезд только по желанию
  mainDictDir: ""
};
const FOLLOW_DELAY_MS = 500;
const MIN_FOLLOW_LEN = 3;
const RussianRhymesPlugin = class extends Plugin {
  settings: RhymesSettings;
  userStress: Record<string, number>;
  localDicts: LocalDict[];
  // словарь создаётся в onload, до него его нет
  dict!: InstanceType<typeof RhymeDict>;
  lastCopyAt: number;
  hiddenDirs: string[];
  dirObserver: MutationObserver | null;
  dirCleanupRegistered?: boolean;
  navArmed: boolean;
  followSync: Debouncer<[], void>;
  lastFollowKey: string;
  badWarned: string;
  missingWarned: string;
  viewClaim: Promise<WorkspaceLeaf | null> | null;
  genUnlocked: boolean;

  constructor(app: App, manifest: PluginManifest) {
    super(app, manifest);
    this.settings = DEFAULT_SETTINGS;
    this.userStress = {};
    this.localDicts = [];
    this.lastCopyAt = 0;
    // папки словарей, спрятанные из проводника (в нижнем регистре, см. applyDictDirStyle)
    this.hiddenDirs = [];
    this.dirObserver = null;
    // после двойного Ctrl+C, пока Ctrl не отпущен, стрелки ←/→ листают разделы панели
    this.navArmed = false;
    // режим «следовать за курсором»: реагируем на паузу в наборе, а не на каждый символ
    this.followSync = debounce(() => this.syncFromCursor(), FOLLOW_DELAY_MS, true);
    // что панель уже показала по редактору; пока это не изменилось, слежение молчит и не
    // перебивает слово, выбранное вручную (двойной клик по чипу, двойной Ctrl+C, поле поиска)
    this.lastFollowKey = "";
    // о каких сломанных личных словарях уже сказали (чтобы не повторяться на каждой загрузке)
    this.badWarned = "";
    // то же про недостающие файлы самого словаря
    this.missingWarned = "";
    // идёт ли прямо сейчас создание вкладки панели (см. claimViewLeaf)
    this.viewClaim = null;
    // пасхалка: раздел «Генератор» открывается словом «фристайл» и живёт до перезапуска.
    // Поэтому не в настройках — в data.json ей делать нечего
    this.genUnlocked = false;
  }
  async onload() {
    let _a;
    // Словарь и вид — до первого await. Пока читается data.json, Obsidian успевает
    // восстановить раскладку, и сохранённая вкладка панели должна найти свой тип
    // зарегистрированным: иначе она в панель не превращается, а onLayoutReady заводит
    // рядом вторую. На телефоне загрузка медленнее, там это и вылезло двумя вкладками
    this.dict = new RhymeDict(this.app, (_a = this.manifest.dir) != null ? _a : "");
    this.registerView(VIEW_TYPE_RHYMES, (leaf) => new RhymesView(leaf, this));
    await this.loadSettings();
    this.syncLocalManifest();
    this.dict.setLocalDir(this.settings.localDictDir);
    this.dict.setMainDir(this.settings.mainDictDir);
    this.applyDictDirStyle();
    this.addRibbonIcon("feather", t("cmdOpen"), () => void this.activateView(null));
    this.addCommand({
      id: "open-panel",
      name: t("cmdOpen"),
      callback: () => void this.activateView(null)
    });
    this.addCommand({
      id: "find-rhymes",
      name: t("cmdFind"),
      callback: () => {
        const w = this.grabWord();
        if (w)
          void this.activateView(w);
      }
    });
    this.addCommand({
      id: "toggle-follow",
      name: t("cmdFollow"),
      callback: () => void this.setFollow(!this.settings.followCursor)
    });
    // копилка набирается правой кнопкой, но разбирать её удобнее с клавиатуры — а на телефоне
    // команды ещё и единственный способ повесить действие на что-то кроме кнопки в панели.
    // checkCallback: пустая копилка — нечего вставлять, команду и показывать незачем
    const withStash = (act: (v: InstanceType<typeof RhymesView>) => void) => (checking: boolean) => {
      const v = this.getRhymesView();
      if (!v || v.stash.length === 0)
        return false;
      if (!checking)
        act(v);
      return true;
    };
    this.addCommand({
      id: "insert-stash",
      name: t("cmdStashInsert"),
      checkCallback: withStash((v) => v.insertList(v.stashText()))
    });
    this.addCommand({
      id: "copy-stash",
      name: t("cmdStashCopy"),
      checkCallback: withStash((v) => {
        void v.writeClipboard(v.stashText()).then((ok) => {
          new Notice(ok ? t("stashCopied") + v.stash.length : t("copyFail"));
        });
      })
    });
    this.addCommand({
      id: "clear-stash",
      name: t("cmdStashClear"),
      checkCallback: withStash((v) => v.stashClear())
    });
    // Ctrl+←/→ в панели листают разделы, но переназначить их было нельзя — теперь можно
    for (const [id, name, dir] of [["next-tab", t("cmdNextTab"), 1], ["prev-tab", t("cmdPrevTab"), -1]] as const) {
      this.addCommand({
        id,
        name,
        checkCallback: (checking: boolean) => {
          const v = this.getRhymesView();
          if (!v || !v.hasWord())
            return false;
          if (!checking)
            v.cycleTab(dir);
          return true;
        }
      });
    }
    this.registerDomEvent(document, "selectionchange", () => {
      if (this.settings.followCursor)
        this.followSync();
    });
    this.registerEvent(
      this.app.workspace.on("editor-change", () => {
        if (this.settings.followCursor)
          this.followSync();
      })
    );
    this.register(() => this.followSync.cancel());
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor) => {
        const w = this.wordFromEditor(editor);
        if (!w)
          return;
        menu.addItem(
          (item) => item.setTitle(t("menuFind") + w + t("menuFindEnd")).setIcon("feather").onClick(() => void this.activateView(w))
        );
      })
    );
    this.registerDomEvent(
      document,
      "keydown",
      (e) => {
        if (!e.ctrlKey && !e.metaKey) {
          this.navArmed = false;
          return;
        }
        if (e.key === "Alt") {
          if (e.repeat)
            return;
          const view = this.getRhymesView();
          if (!view || !view.hasWord())
            return;
          const focusInPanel = view.containerEl.contains(activeDocument.activeElement);
          if (!this.navArmed && !focusInPanel)
            return;
          e.preventDefault();
          e.stopPropagation();
          view.cycleTab(1);
          return;
        }
        if (e.shiftKey || e.altKey)
          return;
        if (e.code === "KeyC") {
          if (e.repeat)
            return;
          const ms = this.settings.doubleCopyMs;
          if (!ms)
            return;
          const now = Date.now();
          if (now - this.lastCopyAt < ms) {
            this.lastCopyAt = 0;
            const w = this.grabWord();
            if (w) {
              this.navArmed = true;
              // Двойной Ctrl+C всегда означает новый поиск рифм. Разделы листает
              // отдельный жест Ctrl+Alt, пока Control остаётся зажатым.
              void this.activateView(w, "rhymes");
            }
          } else {
            this.lastCopyAt = now;
          }
          return;
        }
        if (e.code === "ArrowRight" || e.code === "ArrowLeft") {
          const view = this.getRhymesView();
          if (!view || !view.hasWord())
            return;
          const focusInPanel = view.containerEl.contains(activeDocument.activeElement);
          if (!this.navArmed && !focusInPanel)
            return;
          e.preventDefault();
          e.stopPropagation();
          view.cycleTab(e.code === "ArrowRight" ? 1 : -1);
        }
      },
      { capture: true }
    );
    this.registerDomEvent(
      document,
      "keyup",
      (e) => {
        if (e.key === "Control" || e.key === "Meta")
          this.navArmed = false;
      },
      { capture: true }
    );
    // activeWindow, а не window: правило каталога, и для вынесенной панели оно же верно
    this.registerDomEvent(activeWindow, "blur", () => {
      this.navArmed = false;
    });
    this.addSettingTab(new RhymesSettingTab(this.app, this));
    this.register(() => {
      this.stopped = true;
      this.updateSettingsView = undefined;
      this.clearUpdate();
    });
    this.app.workspace.onLayoutReady(() => {
      // хранилище проиндексировано только сейчас — до этого настоящий регистр папки не узнать
      void this.syncDictDirCase().then(() => this.applyDictDirStyle());
      void this.ensureViewInSidebar(false);
      void this.startupPreload().then(() => this.startUpdateChecks());
    });
  }
  /**
   * Прогрев словаря по выбранному режиму. Вынесено из onLayoutReady отдельным методом:
   * иначе это была бы проводка «настройка → словарь», до которой тесты не дотягиваются.
   */
  startupPreload() {
    const mode = this.startupMode();
    if (mode === "none")
      return Promise.resolve();
    return this.dict.load().then(() => {
      this.warnBadDicts();
      this.warnMissingShards();
      if (mode === "full")
        return this.dict.loadHeavy();
    });
  }
  /** Режим прогрева при старте; data.json правят руками, поэтому значение сверяем. */
  startupMode() {
    const v = this.settings.startupLoad;
    return STARTUP_KEYS.includes(v) ? v : DEFAULT_SETTINGS.startupLoad;
  }
  async loadSettings() {
    let _a;
    // data.json пишем мы сами, но правят его и руками, поэтому форма — «может быть, есть»
    const data = await this.loadData() as PersistedData | null;
    /*
     * Личные словари и ручные ударения читаем ВСЕГДА, а не только когда в файле есть ключ
     * settings. Иначе data.json без него (правка руками, обрезанный файл) отдавал пустой
     * список словарей — и первое же сохранение записывало эту пустоту на диск, отвязав
     * словари от их файлов насовсем.
     */
    this.userStress = data && typeof data.userStress === "object" && data.userStress !== null ? data.userStress : {};
    this.localDicts = data && Array.isArray(data.localDicts)
      ? data.localDicts.map((d: LocalDict) => ({ ...d, enabled: d.enabled !== false, kind: d.kind === "syns" ? "syns" : "defs" }))
      : [];
    const stored: Partial<RhymesSettings> = (_a = data == null ? void 0 : data.settings) != null ? _a : {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, stored);
    if (typeof this.settings.dictUrl !== "string")
      this.settings.dictUrl = DEFAULT_SETTINGS.dictUrl;
    /*
     * Слои лексики. Смотрим на ЗАПИСАННОЕ значение, а не на итог слияния: после
     * Object.assign в lexShow всегда лежит годный массив из умолчаний, поэтому проверка
     * итога не срабатывала никогда — и настройка «показывать редкие» из старых версий
     * при обновлении молча терялась, вместо того чтобы стать четвёртым слоем.
     * Копия обязательна: панель пишет в этот массив по клику на слой, и без неё правка
     * уходила бы в общий образец настроек.
     */
    if (!Array.isArray(stored.lexShow) || stored.lexShow.length !== 4)
      this.settings.lexShow = [true, true, true, this.settings.showRare === true];
    else
      this.settings.lexShow = stored.lexShow.slice();
    if (!["notify", "manual", "auto"].includes(this.settings.dictUpdates))
      this.settings.dictUpdates = "notify";
    delete this.settings.showRare;
    delete this.settings.pageSize;
    // генератор — пасхалка, а не настройка: раньше «фристайл» открывал раздел навсегда,
    // теперь только на текущий запуск. Старое значение из data.json просто выбрасываем
    delete this.settings.genUnlocked;
  }
  /**
   * Отдать словарю список личных словарей целиком. Именно целиком: раньше тут
   * перечислялись поля по одному и kind в список не попадал, поэтому после каждого
   * запуска Obsidian все словари синонимов считались толковыми и уезжали из
   * «Ассоциаций» во «Значение» — до первого повторного импорта.
   */
  syncLocalManifest() {
    this.dict.setLocalManifest(this.localDicts);
  }
  /**
   * Сказать про личные словари, которые лежат на месте, но не читаются. Такой файл плагин
   * не удаляет — его папку носит синхронизация, и удаление уехало бы на второе устройство,
   * — поэтому без предупреждения о поломке можно было бы узнать только по пустой выдаче.
   * Повторяем ровно тогда, когда набор сломанных словарей изменился.
   */
  warnBadDicts() {
    const bad = this.localDicts.filter((d) => this.dict.isLocalBroken(d.id)).map((d) => d.name);
    const key = bad.join(", ");
    if (!bad.length || key === this.badWarned)
      return;
    this.badWarned = key;
    new Notice(t("noticeBadDicts") + key, 1e4);
  }
  /**
   * Сказать про недостающие файлы самого словаря. Отсутствие шарда — не ошибка загрузки:
   * панель работает и без пословиц. Но оборванная закачка выглядит точно так же, а вкладки
   * при этом молча пусты — поэтому один раз называем, чего именно нет.
   */
  warnMissingShards() {
    const missing = this.dict.missingShards;
    const key = missing.join(",");
    if (!missing.length || key === this.missingWarned)
      return;
    this.missingWarned = key;
    new Notice(t("noticeMissingShards") + missing.map((n) => shardTitle(n)).join(", "), 1e4);
  }
  async saveSettings() {
    const data = { settings: this.settings, userStress: this.userStress, localDicts: this.localDicts };
    await this.saveData(data);
  }
  /** Запомненное пользователем ударение слова. */
  getUserStress(word: string) {
    return this.userStress[word];
  }
  setUserStress(word: string, s: number | null) {
    if (s === null)
      delete this.userStress[word];
    else
      this.userStress[word] = s;
    void this.saveSettings();
  }
  /** Слово из выделения/под курсором активного редактора, иначе из window-выделения. */
  grabWord() {
    let _a, _b;
    const mv = this.app.workspace.getActiveViewOfType(MarkdownView);
    let raw = "";
    if (mv)
      raw = this.rawFromEditor(mv.editor);
    if (!raw)
      raw = (_b = (_a = activeWindow.getSelection()) == null ? void 0 : _a.toString()) != null ? _b : "";
    return this.extractWord(raw);
  }
  wordFromEditor(editor: Editor) {
    return this.extractWord(this.rawFromEditor(editor));
  }
  rawFromEditor(editor: Editor) {
    const sel = editor.getSelection();
    if (sel)
      return sel;
    const range = editor.wordAt(editor.getCursor());
    return range ? editor.getRange(range.from, range.to) : "";
  }
  extractWord(raw: string) {
    const ws = raw.toLowerCase().replace(/[’‘]/g, "'")
      .match(/[a-z]+(?:['-][a-z]+)*|[а-яё]+(?:-[а-яё]+)*/g);
    return ws && ws.length ? ws[ws.length - 1] : null;
  }
  /**
   * Редактор, куда вставлять слово из панели: активный, а если фокус забрала сама панель —
   * последняя заметка основной области. В режиме чтения вставлять некуда.
   */
  getEditor() {
    let _a;
    const mv = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (mv)
      return mv.getMode() === "source" ? mv.editor : null;
    const view = (_a = this.app.workspace.getMostRecentLeaf()) == null ? void 0 : _a.view;
    if (view instanceof MarkdownView && view.getMode() === "source")
      return view.editor;
    return null;
  }
  getRhymesView() {
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_RHYMES)[0];
    return leaf && leaf.view instanceof RhymesView ? leaf.view : null;
  }
  /** Включить/выключить слежение за курсором (кнопка в панели, команда, настройка). */
  async setFollow(on: boolean) {
    let _a, _b;
    this.settings.followCursor = on;
    await this.saveSettings();
    (_a = this.getRhymesView()) == null ? void 0 : _a.updateFollowBtn();
    new Notice(t(on ? "followOn" : "followOff"));
    if (!on)
      return;
    const leaf = await this.ensureViewInSidebar(true);
    if (leaf == null ? void 0 : leaf.isDeferred)
      await leaf.loadIfDeferred();
    if (this.dict.status === "idle" || this.dict.status === "loading")
      await this.dict.load();
    if (this.dict.status !== "ready") {
      new Notice(t("dictMissing"));
      return;
    }
    (_b = this.getRhymesView()) == null ? void 0 : _b.leaveGenerator();
    this.syncFromCursor(true);
  }
  /**
   * Показать в панели рифмы к последнему слову строки, где стоит курсор.
   * useRecent — брать последний редактор, даже если активна сама панель (сразу после её раскрытия).
   */
  syncFromCursor(useRecent = false) {
    if (!this.settings.followCursor)
      return;
    const view = this.getRhymesView();
    if (!view || !view.containerEl.isShown())
      return;
    let mv = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!mv && useRecent) {
      const leaf = this.app.workspace.getMostRecentLeaf();
      if (leaf && leaf.view instanceof MarkdownView)
        mv = leaf.view;
    }
    if (!mv || mv.getMode() !== "source")
      return;
    const selection = mv.editor.getSelection();
    const cursor = mv.editor.getCursor();
    const source = selection || mv.editor.getLine(cursor.line);
    // конец строки в ключе: уход курсора с конца в середину возвращает рифмы к своей строке
    const key = selection ? "s\n" + selection : cursor.line + "\n" + source + "\n" + (cursor.ch >= source.replace(/\s+$/, "").length);
    if (!useRecent && key === this.lastFollowKey)
      return;
    this.lastFollowKey = key;
    const partner = selection ? null : this.partnerLine(mv.editor, cursor.line, cursor.ch);
    const word = partner ? partner.word : this.extractWord(source);
    if (word && word.length >= MIN_FOLLOW_LEN) {
      view.followWord(word, partner ? partner.text : "").catch((e) => console.error("Russian Rhymes: follow failed", e));
    }
  }
  /**
   * Предыдущая строка, к которой рифмуется дописываемая: курсор на пустой строке сразу за
   * строкой или в конце последней строки строфы. Иначе (правка середины строфы, новая
   * строфа) — null, и панель, как раньше, берёт последнее слово своей строки.
   */
  partnerLine(editor: Editor, line: number, ch: number) {
    const own = editor.getLine(line);
    if (own.trim() !== "") {
      if (ch < own.replace(/s+$/, "").length)
        return null;
      if (line + 1 < editor.lineCount() && editor.getLine(line + 1).trim() !== "")
        return null;
    }
    // имя говорящего и ремарку перешагиваем: это не стих; пустая строка и заголовок — конец строфы
    for (let i = line - 1; i >= 0 && i >= line - 4; i--) {
      const text = editor.getLine(i);
      const w = this.extractWord(text);
      if (!w || !/[а-яё]/.test(w) || /^s*#/.test(text))
        return null;
      if (!isSpeakerLine(text))
        return { word: w, text: text.trim() };
    }
    return null;
  }
  /**
   * Спрятать папку личных словарей в проводнике: она служебная, .gz из неё всё равно не
   * открыть, а в поиск, граф и быстрое переключение такие файлы и так не попадают.
   * Держать их в папке плагина нельзя — её не носит синхронизация.
   */
  applyDictDirStyle() {
    if (!this.dirCleanupRegistered) {
      this.dirCleanupRegistered = true;
      this.register(() => {
        if (this.dirObserver) {
          this.dirObserver.disconnect();
          this.dirObserver = null;
        }
        this.hiddenDirs = [];
        this.markHiddenDirs();
      });
    }
    // и личные словари, и основной: обе папки лежат в хранилище только ради синхронизации,
    // в дереве файлов им делать нечего
    const dirs = this.settings.hideDictDir ? [this.dict.localDir, this.dict.mainDir].filter((d, i, a) => d && a.indexOf(d) === i) : [];
    // сравниваем в нижнем регистре: на Windows папка на диске может называться иначе,
    // чем записано в настройке, и точное сравнение промахивалось
    this.hiddenDirs = dirs.map((d) => d.toLowerCase());
    this.markHiddenDirs();
    // прятать нечего — и следить за проводником незачем: наблюдатель просыпался бы на
    // каждом раскрытии папки до конца сеанса
    if (this.hiddenDirs.length === 0 && this.dirObserver) {
      this.dirObserver.disconnect();
      this.dirObserver = null;
      return;
    }
    this.watchFileExplorer();
  }
  /** Поставить класс на строки проводника, отвечающие спрятанным папкам, и снять со всех прочих. */
  markHiddenDirs() {
    const titles = document.querySelectorAll(".nav-folder-title[data-path]");
    for (let i = 0; i < titles.length; i++) {
      const title = titles[i];
      const folder = title.parentElement;
      if (!folder || !folder.classList.contains("nav-folder"))
        continue;
      const path = title.getAttribute("data-path") || "";
      folder.classList.toggle("rr-hidden-dir", this.hiddenDirs.includes(path.toLowerCase()));
    }
  }
  /**
   * Проводник пересобирает строки папок при каждом раскрытии, а переименование меняет
   * data-path — класс приходится возвращать. Следим за контейнером проводника, а не за
   * body: набор текста в редакторе сыпал бы мутациями без остановки. Слушаем только
   * childList, поэтому класс (мутация атрибута) не вызывает обработчик повторно.
   */
  watchFileExplorer() {
    if (this.dirObserver || !this.hiddenDirs.length)
      return;
    const leaf = this.app.workspace.getLeavesOfType("file-explorer")[0];
    if (!leaf)
      return;
    this.dirObserver = new MutationObserver(() => this.markHiddenDirs());
    this.dirObserver.observe(leaf.view.containerEl, { childList: true, subtree: true });
  }
  /**
   * Привести путь папки к тому регистру, в каком она лежит в хранилище. Windows считает
   * «Словари Рифм» и «Словари рифм» одной папкой, а дерево файлов, синхронизация и
   * регистрозависимые системы — разными: там бы завелась вторая папка, а словари пропали.
   */
  async syncDictDirCase() {
    const dir = this.dict.localDir;
    if (!dir)
      return;
    const real = this.realDirPath(dir);
    if (real === dir)
      return;
    this.settings.localDictDir = real;
    this.dict.setLocalDir(real);
    await this.saveSettings();
  }
  realDirPath(dir: string) {
    const exact = this.app.vault.getAbstractFileByPath(dir);
    if (exact)
      return exact.path;
    const lower = dir.toLowerCase();
    // папку узнаём по children, а не instanceof TFolder: тестовый стенд подаёт сюда
    // обычные объекты, и проверка на класс его бы сломала. Приведение — к форме, а не
    // к самому TFolder: линтер каталога справедливо не любит приведения к TFile/TFolder
    const isFolder = (f: TAbstractFile): f is TFolder => Array.isArray((f as { children?: unknown }).children);
    for (const f of this.app.vault.getAllLoadedFiles()) {
      if (isFolder(f) && f.path.toLowerCase() === lower)
        return f.path;
    }
    return dir;
  }
  /** Перерисовать открытую панель (после подключения/очистки личного словаря). */
  refreshPanel() {
    let _a;
    (_a = this.getRhymesView()) == null ? void 0 : _a.refresh();
  }
  /** Вкладка панели всегда существует в правом сайдбаре (урок мобильной версии Songwriter). */
  async ensureViewInSidebar(reveal: boolean) {
    const leaf = await this.claimViewLeaf();
    if (!leaf)
      return null;
    if (reveal)
      await this.app.workspace.revealLeaf(leaf);
    return leaf;
  }
  /**
   * Единственная вкладка панели: найденная, иначе созданная. Два обстоятельства, из-за
   * которых их заводилось две. Первое: создание идёт через await, поэтому два вызова
   * подряд (старт и тут же нажатие на ленту) оба видели «вкладки нет» — теперь второй
   * ждёт то же обещание. Второе: лишние вкладки всё равно могли остаться от прошлых
   * запусков, поэтому найденные сверх первой закрываем — панель по замыслу одна.
   */
  claimViewLeaf() {
    // явное сравнение, а не проверка на истинность: поле — обещание либо null
    if (this.viewClaim !== null)
      return this.viewClaim;
    const claim = (async () => {
      const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_RHYMES);
      for (const extra of existing.slice(1))
        extra.detach();
      if (existing.length > 0)
        return existing[0];
      const leaf = this.app.workspace.getRightLeaf(false);
      if (!leaf)
        return null;
      await leaf.setViewState({ type: VIEW_TYPE_RHYMES, active: false });
      return leaf;
    })();
    this.viewClaim = claim;
    // держим обещание только на время создания: вкладку могут и закрыть, тогда нужна новая
    void claim.then(() => {
      if (this.viewClaim === claim)
        this.viewClaim = null;
    }, () => {
      if (this.viewClaim === claim)
        this.viewClaim = null;
    });
    return claim;
  }
  async activateView(word: string | null, targetTab?: "rhymes") {
    const leaf = await this.ensureViewInSidebar(true);
    if (!leaf)
      return;
    if (leaf.isDeferred)
      await leaf.loadIfDeferred();
    if (!(leaf.view instanceof RhymesView))
      return;
    if (word)
      await leaf.view.showWord(word, targetTab);
    else
      leaf.view.focusSearch();
  }
  private checking = false;
  private stopped = false;
  private prompt: Notice | null = null;
  private transfer: Promise<{ ok: boolean; failed: string[] }> | null = null;
  pendingUpdate: UpdatePlan | null = null;
  updateSettingsView?: () => void;

  private lastCheck = 0;
  private get checkKey() {
    return "russian-rhymes:last-check:" + this.app.vault.getName() + ":" + this.dict.targetDictDir();
  }
  private markChecked() {
    this.lastCheck = Date.now();
    try { activeWindow.localStorage.setItem(this.checkKey, String(this.lastCheck)); }
    catch { /* локальное хранилище может быть отключено */ }
  }
  clearUpdate() {
    this.prompt?.hide();
    this.prompt = null;
    this.pendingUpdate = null;
    this.updateSettingsView?.();
  }
  private startUpdateChecks() {
    if (this.stopped) return;
    void this.checkDictionary();
    this.registerInterval(window.setInterval((): void => { void this.checkDictionary(); }, 60 * 60 * 1000));
  }
  async checkDictionary(manual = false) {
    if (this.checking || this.transfer || this.stopped) return;
    if (!this.settings.dictUrl.trim()) {
      if (manual) new Notice(t("upError"));
      return;
    }
    const mode = this.settings.dictUpdates;
    if (!manual) {
      if (mode === "manual") return;
      let last = this.lastCheck;
      try { last = Number(activeWindow.localStorage.getItem(this.checkKey)) || last; }
      catch { /* остаётся отметка текущего запуска */ }
      const elapsed = Date.now() - last;
      if (elapsed >= 0 && elapsed < 86400000) return;
    }
    this.checking = true;
    const url = this.settings.dictUrl;
    const dir = this.dict.targetDictDir();
    try {
      const local = await this.dict.localDictionary();
      if (!local.installed || this.stopped || this.transfer) return;
      if (!manual) this.markChecked();
      const plan = await this.dict.updatePlan(url);
      if (this.stopped || this.transfer || url !== this.settings.dictUrl || dir !== this.dict.targetDictDir()
          || (!manual && mode !== this.settings.dictUpdates)) return;
      if (!plan.installed || (!manual && !plan.manifest.version)) return;
      if (manual) this.markChecked();
      this.clearUpdate();
      if (!plan.changes.length) {
        // В версиях до 2.8.1 скачивание не сохраняло files.json.
        if (plan.manifest.version && local.version !== plan.manifest.version)
          await rememberVersion(this.app.vault.adapter, plan);
        this.updateSettingsView?.();
        if (manual) new Notice(t("upCurrent"));
        return;
      }
      this.pendingUpdate = plan;
      this.updateSettingsView?.();
      if (mode === "auto" && !manual) {
        await this.runUpdate(plan);
        return;
      }
      const body = activeDocument.createDocumentFragment();
      body.createDiv({ text: this.updateSummary(plan) });
      const button = body.createEl("button", { text: t("upNow"), cls: "mod-cta rr-update-button" });
      button.addEventListener("click", () => {
        if (this.pendingUpdate === plan) void this.runUpdate(plan);
      });
      this.prompt = new Notice(body, 20000);
    } catch (err) {
      if (manual) new Notice(t("upError"));
      console.debug("Russian Rhymes: dictionary check failed", err);
    } finally {
      this.checking = false;
    }
  }
  updateSummary(plan: UpdatePlan) {
    return [t("upAvailable"), plan.manifest.version, Math.ceil(plan.bytes / 1048576) + " " + t("unitMb")].filter(Boolean).join(" · ");
  }
  async runUpdate(plan?: UpdatePlan) {
    if (this.transfer || this.stopped || (plan && this.pendingUpdate !== plan)) return;
    const notice = new Notice(t("dlProgress"), 0);
    this.clearUpdate();
    const result = await this.downloadDict((done, total) => notice.setMessage(t("dlProgress") + " " + done + "/" + total), plan);
    notice.hide();
    if (this.stopped) return;
    if (result.failed.length) new Notice(t("dlFailedFiles") + result.failed.join(", "), 10000);
    else new Notice(result.ok ? (plan ? t("upDone") : t("dlDone")) : t("dlFailed"));
    // Не сбрасывать показанные слова и очередь генератора посреди фристайла.
    if (result.ok && !result.failed.length && this.getRhymesView()?.tab !== "gen")
      this.refreshPanel();
    this.updateSettingsView?.();
  }
  get downloading() { return !!this.transfer; }
  downloadDict(onProgress?: (done: number, total: number, name: string) => void, plan?: UpdatePlan) {
    if (!this.transfer) {
      this.transfer = this.performDownload(onProgress, plan).finally(() => {
        this.transfer = null;
        this.updateSettingsView?.();
      });
    }
    return this.transfer;
  }
  private async performDownload(onProgress?: (done: number, total: number, name: string) => void, plan?: UpdatePlan) {
    try {
      const report = await this.dict.downloadDict(this.settings.dictUrl, onProgress, plan);
      if (!report.failed.length) this.markChecked();
      if (this.stopped) return { ok: false, failed: report.failed };
      if (!report.failed.length || this.dict.status !== "ready") {
        await this.dict.reloadAfterDownload();
        if (this.startupMode() === "full") await this.dict.loadHeavy();
      }
      return { ok: this.dict.status === "ready", failed: report.failed };
    } catch (err) {
      console.error("Russian Rhymes: dict download failed", err);
      return { ok: false, failed: [] };
    }
  }
};
const RhymesSettingTab = class extends PluginSettingTab {
  plugin: InstanceType<typeof RussianRhymesPlugin>;

  constructor(app: App, plugin: InstanceType<typeof RussianRhymesPlugin>) {
    super(app, plugin);
    this.plugin = plugin;
  }
  /**
   * Настройки объявлены декларативно (Obsidian 1.13+): приложение рисует их само и,
   * главное, находит поиском по настройкам.
   *
   * Императивными (через render) остались только те строки, которым декларативной формы
   * не хватает: кнопка скачивания гасит себя на время работы, поля папок применяются
   * по потере фокуса, а списки личных словарей — это не настройки, а данные
   * пользователя со своим переименованием, тумблерами и перетаскиванием.
   *
   * Ниже есть и display(): весь декларативный слой появился в 1.13, и приложение
   * постарше о нём не знает — вкладка настроек открывалась пустой. См. display().
   */
  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      {
        name: t("settingDouble"),
        desc: t("settingDoubleDesc"),
        control: {
          type: "number",
          key: "doubleCopyMs",
          defaultValue: DEFAULT_SETTINGS.doubleCopyMs,
          placeholder: String(DEFAULT_SETTINGS.doubleCopyMs),
          min: 0,
          max: 2e3
        }
      },
      {
        name: t("settingFollow"),
        desc: t("settingFollowDesc"),
        control: { type: "toggle", key: "followCursor" }
      },
      {
        name: t("settingStartup"),
        desc: t("settingStartupDesc"),
        control: {
          type: "dropdown",
          key: "startupLoad",
          defaultValue: DEFAULT_SETTINGS.startupLoad,
          options: { none: t("startupNone"), rhymes: t("startupRhymes"), full: t("startupFull") }
        }
      },
      {
        type: "group",
        heading: t("dlHeading"),
        items: [
          {
            name: t("settingUrl"),
            desc: t("settingUrlDesc"),
            control: { type: "text", key: "dictUrl" }
          },
          {
            name: t("upMode"), desc: t("upModeDesc"),
            control: { type: "dropdown", key: "dictUpdates", defaultValue: "notify",
              options: { notify: t("upNotify"), auto: t("upAuto"), manual: t("upManual") } }
          },
          { name: t("upVersion"), desc: t("dlDesc"), render: (setting) => this.renderDownload(setting) },
          { name: t("mainFolder"), desc: t("mainFolderDesc"), render: (setting) => this.renderFolder(setting, "main") },
          { name: t("invFiles"), desc: t("invDesc"), render: (setting) => this.renderInventory(setting) },
          { name: t("stressTitle"), desc: t("stressDesc"), render: (setting) => this.renderStresses(setting) }
        ]
      },
      {
        type: "group",
        heading: t("locHeading"),
        items: [
          { name: t("locFolder"), desc: t("locFolderDesc"), render: (setting) => this.renderFolder(setting, "local") },
          {
            name: t("locHideDir"),
            desc: t("locHideDirDesc"),
            control: { type: "toggle", key: "hideDictDir" }
          }
        ]
      },
      this.dictSection("defs", t("locDefs"), t("locReorderHint")),
      this.dictSection("syns", t("locSyns"), t("locSynsHint"))
    ];
  }
  /**
   * Запасная отрисовка вкладки настроек — для приложения, которое не знает про
   * декларативные настройки: весь этот слой (getSettingDefinitions/getControlValue/
   * setControlValue/update) появился только в Obsidian 1.13. На 1.13+ приложение при
   * непустом getSettingDefinitions() display() не вызывает вовсе, поэтому здесь ничего
   * не дублируется; а на устройстве, отставшем по версии, это единственный способ
   * увидеть настройки — иначе вкладка открывалась пустой, и ни папку словаря задать,
   * ни личный словарь подключить было нельзя. Список строк один и тот же, так что
   * расходиться двум формам не с чего.
   */
  display() {
    const host = this.containerEl;
    host.empty();
    for (const item of this.getSettingDefinitions())
      this.renderLegacyItem(host, item);
  }
  /** Одна строка (или группа строк) старым способом — через Setting. */
  renderLegacyItem(host: HTMLElement, item: SettingDefinitionItem) {
    const group = item as SettingDefinitionGroup;
    if (group.type === "group" || group.type === "list") {
      if (group.heading)
        new Setting(host).setName(group.heading).setHeading();
      for (const sub of group.items || [])
        this.renderLegacyItem(host, sub as SettingDefinitionItem);
      return;
    }
    const def = item as SettingDefinition;
    const setting = new Setting(host);
    setting.setName(def.name);
    if (def.desc)
      setting.setDesc(def.desc);
    if (def.render) {
      // group-аргумент нашим отрисовщикам не нужен, они его и не берут
      def.render(setting, null as unknown as SettingGroup);
      return;
    }
    if (def.control)
      this.renderLegacyControl(setting, def.control);
  }
  /**
   * Поле ввода старым способом. Поддержаны ровно те виды, которые плагин объявляет
   * (переключатель, число, строка, выпадающий список) — заводить остальные незачем,
   * их некому показать.
   */
  renderLegacyControl(setting: Setting, control: SettingControl) {
    const key = control.key;
    const value = this.getControlValue(key);
    if (control.type === "toggle") {
      setting.addToggle((c) => c.setValue(value === true).onChange((v) => void this.setControlValue(key, v)));
      return;
    }
    if (control.type === "dropdown") {
      setting.addDropdown((c) => {
        c.addOptions(control.options);
        c.setValue(String(value != null ? value : ""));
        c.onChange((v) => void this.setControlValue(key, v));
      });
      return;
    }
    if (control.type === "number") {
      setting.addText((c) => {
        c.inputEl.type = "number";
        if (control.placeholder)
          c.setPlaceholder(control.placeholder);
        c.setValue(value == null ? "" : String(value));
        // по change, а не на каждый символ: иначе «40» по дороге к «400» успевало сохраниться
        c.inputEl.addEventListener("change", () => void this.setControlValue(key, Number(c.getValue())));
      });
      return;
    }
    if (control.type === "text") {
      setting.addText((c) => {
        c.setValue(typeof value === "string" ? value : "");
        c.inputEl.addEventListener("change", () => void this.setControlValue(key, c.getValue()));
      });
    }
  }
  /**
   * Перерисовать вкладку. update() — часть того же декларативного слоя, что и всё
   * остальное, и на старом приложении его просто нет: там перерисовываем сами.
   *
   * Обращаемся к update() через нетипизированную ссылку намеренно. Метод появился
   * в 1.13, а плагин заявляет 1.7.2, и проверка каталога (no-unsupported-api) читает
   * типы: прямое this.update() для неё — вызов API новее заявленного. Проверка на
   * typeof здесь и есть тот самый разбор версий, которого она требует.
   */
  refresh() {
    const tab = this as unknown as { update?: () => void };
    if (typeof tab.update === "function")
      tab.update();
    else if (this.containerEl)
      this.display();
  }
  /** startupLoad валидируем: data.json правят руками. Остальное читается как есть. */
  getControlValue(key: string): unknown {
    if (key === "startupLoad")
      return this.plugin.startupMode();
    return (this.plugin.settings as unknown as Record<string, unknown>)[key];
  }
  /**
   * Базовая реализация только пишет значение в plugin.settings, а половине настроек
   * нужны побочные действия — они и собраны здесь.
   */
  async setControlValue(key: string, value: unknown) {
    // setFollow сам пишет настройку и сохраняет: поднимает панель, обновляет кнопку, грузит словарь
    if (key === "followCursor") {
      await this.plugin.setFollow(!!value);
      return;
    }
    let v = value;
    if (key === "doubleCopyMs") {
      const n = Number(v);
      v = Number.isFinite(n) && n >= 0 ? Math.min(n, 2e3) : DEFAULT_SETTINGS.doubleCopyMs;
    }
    // значение приходит как unknown: строку чистим, всё прочее (правленый вручную
    // data.json) откатываем к адресу по умолчанию, а не приводим к «[object Object]»
    if (key === "dictUrl")
      v = typeof v === "string" ? v.trim() : DEFAULT_SETTINGS.dictUrl;
    if (key === "startupLoad")
      v = typeof v === "string" && STARTUP_KEYS.includes(v) ? v : DEFAULT_SETTINGS.startupLoad;
    // настройки адресуются строковым ключом — так устроен декларативный API
    (this.plugin.settings as unknown as Record<string, unknown>)[key] = v;
    await this.plugin.saveSettings();
    if (key === "dictUpdates" && v === "auto" && this.plugin.pendingUpdate)
      await this.plugin.runUpdate(this.plugin.pendingUpdate);
    else if (key === "dictUrl" || key === "dictUpdates") {
      this.plugin.clearUpdate();
      if (key === "dictUpdates" && v !== "manual")
        void this.plugin.checkDictionary();
    }
    if (key === "hideDictDir")
      this.plugin.applyDictDirStyle();
    // добавить в память можно сразу, освободить — только перезапуском
    if (key === "startupLoad" && v === "full")
      void this.plugin.dict.loadHeavy();
  }
  renderDownload(setting: Setting) {
    const plugin = this.plugin;
    setting.addButton((btn) => {
      let installed = false;
      const refresh = async () => {
        const local = await plugin.dict.localDictionary().catch((): null => null);
        if (!local) {
          setting.setDesc(t("upError"));
          return;
        }
        if (plugin.updateSettingsView !== refresh) return;
        installed = local.installed;
        const status = installed ? (local.version || t("upUnknown")) : t("dlDesc");
        setting.setDesc(plugin.pendingUpdate ? status + " · " + plugin.updateSummary(plugin.pendingUpdate) : status);
        btn.setButtonText(plugin.pendingUpdate ? t("upNow") : installed ? t("upCheck") : t("dlBtn"));
        btn.setDisabled(plugin.downloading);
      };
      plugin.updateSettingsView = refresh;
      void refresh();
      btn.setDisabled(true).setCta().onClick(async () => {
        btn.setDisabled(true);
        try {
          if (plugin.pendingUpdate) await plugin.runUpdate(plugin.pendingUpdate);
          else if (installed) await plugin.checkDictionary(true);
          else await plugin.runUpdate();
        } finally {
          await refresh();
          this.refresh();
        }
      });
    });
  }
  /**
   * Поле папки словарей. Применяется по потере фокуса, а не на каждый символ: иначе
   * по дороге завелись бы папки «С», «Сл», «Сло»… Ровно поэтому тут не декларативный
   * text — тот пишет значение на каждое изменение.
   */
  renderFolder(setting: Setting, which: string) {
    const main = which === "main";
    setting.addText((text) => {
      text.setPlaceholder(main ? t("mainFolderHint") : DEFAULT_SETTINGS.localDictDir);
      text.setValue(main ? this.plugin.settings.mainDictDir : this.plugin.settings.localDictDir);
      text.inputEl.addEventListener("blur", () => {
        if (main)
          void this.changeMainFolder(text.getValue());
        else
          void this.changeDictFolder(text.getValue());
      });
    });
  }
  /**
   * Сменить папку основного словаря и перетащить туда файлы. Это десятки мегабайт,
   * поэтому с индикатором; по дороге читать словарь нельзя — сбрасываем его после.
   */
  async changeMainFolder(value: string) {
    const dict = this.plugin.dict;
    if (this.plugin.downloading) {
      new Notice(t("dlProgress"));
      return;
    }
    this.plugin.clearUpdate();
    const old = dict.activeDictDir;
    dict.setMainDir(value);
    this.plugin.settings.mainDictDir = dict.mainDir;
    await this.plugin.saveSettings();
    if (dict.targetDictDir() === old) {
      this.plugin.applyDictDirStyle();
      return;
    }
    const notice = new Notice(t("mainMoving"), 0);
    let moved = 0;
    try {
      moved = await dict.relocateDict(old, (done, total, name) => notice.setMessage(`${t("mainMoving")} ${done}/${total} \xB7 ${name}`));
    } catch (e) {
      console.error("Russian Rhymes: не удалось перенести словарь", e);
    }
    notice.hide();
    new Notice(moved > 0 ? `${t("mainMoved")} ${moved}` : t("mainNothingMoved"));
    this.plugin.applyDictDirStyle();
    await dict.reloadAfterDownload();
    this.plugin.updateSettingsView?.();
    this.plugin.refreshPanel();
  }
  /** Сменить папку личных словарей и перетащить в неё уже импортированные файлы. */
  async changeDictFolder(value: string) {
    const dict = this.plugin.dict;
    const old = dict.localDir;
    dict.setLocalDir(value);
    if (dict.localDir === old)
      return;
    this.plugin.settings.localDictDir = dict.localDir;
    await this.plugin.saveSettings();
    try {
      const moved = await dict.relocateLocalDicts(old);
      await this.plugin.syncDictDirCase();
      this.plugin.applyDictDirStyle();
      new Notice(t("locMoved") + moved);
    } catch (e) {
      console.error("Russian Rhymes: moving personal dictionaries failed", e);
      new Notice(t("locMoveFail"));
    }
    this.refresh();
  }
  /**
   * Секция личных словарей одного вида: толковые идут в «Значение», синонимические —
   * в «Синонимы». Это данные пользователя, а не настройки, поэтому декларативной формы
   * тут нет: у строк своё переименование, тумблер, удаление и перетаскивание.
   */
  dictSection(kind: DictKind, title: string, hint: string): SettingDefinitionItem {
    const dicts = this.plugin.localDicts.filter((d) => (d.kind === "syns" ? "syns" : "defs") === kind);
    return {
      type: "group",
      items: [
        {
          name: title,
          desc: dicts.length ? hint : t("locEmpty"),
          render: (setting) => this.renderDictSection(setting, kind, dicts)
        }
      ]
    };
  }
  /**
   * Куда класть широкий блок строки настроек — список словарей, файлов, ударений.
   *
   * НЕ в group.listEl, хотя место выглядит подходящим. Сразу после наших render Obsidian
   * зовёт listEl.setChildrenInPlace(<строки группы>) и выбрасывает оттуда всё, что строкой
   * не является. Блок исчезал молча: ни ошибки в консоли, ни следа — заголовок и кнопка
   * на месте, а списка нет. Сама строка в этот перечень входит, поэтому внутри неё блок
   * уборку переживает; своя полоса ему выдаётся классом (см. .setting-item.rr-wide).
   */
  wideHost(setting: Setting) {
    setting.settingEl.addClass("rr-wide");
    return setting.settingEl;
  }
  /**
   * Инвентарь словаря: что из двадцати файлов лежит на диске. Единственное место, где
   * видно оборванную закачку — до этого недостающий шард просто оборачивался пустой
   * вкладкой. Читается с диска, поэтому список заполняется после ответа, а не сразу.
   */
  renderInventory(setting: Setting) {
    const listEl = this.wideHost(setting).createDiv({ cls: "rr-shards" });
    listEl.createDiv({ cls: "rr-shard-note", text: t("invLoading") });
    // «Проверить заново» обязана лезть на диск, а не показывать запомненное: за этим
    // кнопку и нажимают — например, докачав файл руками
    const fill = (refresh = false) => {
      void this.plugin.dict.inventory(refresh).then((inv) => {
        listEl.empty();
        renderShardList(listEl, inv, true);
      });
    };
    setting.addExtraButton((btn) => {
      btn.setIcon("refresh-cw").setTooltip(t("invRefresh"));
      btn.onClick(() => fill(true));
    });
    fill();
    // строку могут перерисовать в одиночку, а список висит рядом с ней, не внутри
    return () => listEl.remove();
  }
  /**
   * Ручные ударения. Клик по гласной запоминается навсегда и лежит в data.json, где его
   * никто не видит: ошиблись один раз — и слово с тех пор рифмуется не туда, а отменить
   * это можно было только повторным кликом по правильной гласной, если вспомнить, где.
   * Здесь их видно списком, каждое снимается по клику.
   */
  renderStresses(setting: Setting) {
    const listEl = this.wideHost(setting).createDiv({ cls: "rr-stresses" });
    const fill = () => {
      listEl.empty();
      const words = Object.keys(this.plugin.userStress).sort();
      if (words.length === 0) {
        listEl.createDiv({ cls: "rr-shard-note", text: t("stressEmpty") });
        return;
      }
      for (const w of words) {
        const chip = listEl.createSpan({ cls: "rr-chip rr-stress-chip", text: markStress(w, this.plugin.userStress[w]) });
        chip.title = t("stressRemoveHint");
        chip.addEventListener("click", () => {
          this.plugin.setUserStress(w, null);
          void this.plugin.saveSettings();
          this.plugin.refreshPanel();
          fill();
        });
      }
    };
    setting.addExtraButton((btn) => {
      btn.setIcon("rotate-ccw").setTooltip(t("stressReset"));
      btn.onClick(() => {
        for (const w of Object.keys(this.plugin.userStress))
          this.plugin.setUserStress(w, null);
        void this.plugin.saveSettings();
        this.plugin.refreshPanel();
        fill();
      });
    });
    fill();
    return () => listEl.remove();
  }
  renderDictSection(setting: Setting, kind: DictKind, dicts: LocalDict[]) {
    const label = setting.controlEl.createEl("label", { cls: "rr-add-btn", text: t("btnAddDsl") });
    const fileInput = label.createEl("input", {
      cls: "rr-file-hidden",
      attr: { type: "file", accept: ".dsl,.dz", multiple: "true" }
    });
    fileInput.addEventListener("change", () => {
      const files = fileInput.files ? Array.from(fileInput.files) : [];
      fileInput.value = "";
      if (files.length)
        void this.importFiles(files, kind);
    });
    if (!dicts.length)
      return;
    const listEl = this.wideHost(setting).createDiv({ cls: "rr-dictlist" });
    this.fillDictList(listEl, dicts);
    // строку могут перерисовать в одиночку, а список висит рядом с ней, не внутри:
    // без уборки он остался бы и продублировался
    return () => listEl.remove();
  }
  /** Список личных словарей: строки с ручкой перетаскивания, именем, счётчиком и удалением. */
  fillDictList(listEl: HTMLElement, dicts: LocalDict[]) {
    let dragId: string | null = null;
    for (const d of dicts) {
      const row = listEl.createDiv({ cls: "rr-dictrow" });
      row.dataset.id = d.id;
      if (!d.enabled)
        row.addClass("is-off");
      const grip = row.createSpan({ cls: "rr-dictgrip", attr: { "aria-label": t("locReorderHint") } });
      setIcon(grip, "grip-vertical");
      grip.addEventListener("mousedown", () => row.setAttr("draggable", "true"));
      const nameInput = row.createEl("input", { cls: "rr-dictname", attr: { type: "text", spellcheck: "false" } });
      nameInput.value = d.name;
      nameInput.addEventListener("mousedown", () => row.setAttr("draggable", "false"));
      nameInput.addEventListener("change", () => {
        d.name = nameInput.value.trim() || d.name;
        nameInput.value = d.name;
        this.plugin.dict.renameDict(d.id, d.name);
        this.plugin.syncLocalManifest();
        void this.plugin.saveSettings();
        this.plugin.refreshPanel();
      });
      const wordsEl = row.createSpan({ cls: "rr-dictwords", text: `${d.words}${t("locWords")}` });
      // список словарей приезжает синхронизацией, а файлы — нет; честно говорим, чего тут нет.
      // файл может и лежать, но не распаковываться — тогда число слов из настроек соврало бы
      if (this.plugin.dict.isLocalBroken(d.id)) {
        row.addClass("is-missing");
        wordsEl.setText(t("locBadFile"));
        wordsEl.title = t("locBadFileHint");
      } else {
        void this.plugin.dict.localFileExists(d.id).then((ok) => {
          if (ok)
            return;
          row.addClass("is-missing");
          wordsEl.setText(t("locNoFile"));
          wordsEl.title = t("locNoFileHint");
        });
      }
      const toggle = new ToggleComponent(row);
      toggle.toggleEl.addClass("rr-dicttoggle");
      toggle.setTooltip(t("locToggleHint"));
      toggle.setValue(d.enabled).onChange((v) => {
        d.enabled = v;
        row.toggleClass("is-off", !v);
        this.plugin.dict.setEnabled(d.id, v);
        void this.plugin.saveSettings();
        this.plugin.refreshPanel();
      });
      const del = row.createSpan({ cls: "rr-dictdel", attr: { "aria-label": t("btnClear") } });
      setIcon(del, "trash");
      del.addEventListener("click", () => void this.removeDict(d.id));
      row.addEventListener("dragstart", (e: DragEvent) => {
        let _a;
        dragId = d.id;
        row.addClass("is-dragging");
        (_a = e.dataTransfer) == null ? void 0 : _a.setData("text/plain", d.id);
        if (e.dataTransfer)
          e.dataTransfer.effectAllowed = "move";
      });
      row.addEventListener("dragend", () => {
        row.removeClass("is-dragging");
        row.setAttr("draggable", "false");
      });
      row.addEventListener("dragover", (e: DragEvent) => {
        e.preventDefault();
        if (e.dataTransfer)
          e.dataTransfer.dropEffect = "move";
        row.addClass("is-drop");
      });
      row.addEventListener("dragleave", () => row.removeClass("is-drop"));
      row.addEventListener("drop", (e: DragEvent) => {
        let _a;
        e.preventDefault();
        row.removeClass("is-drop");
        // из соседнего списка тянут мимо dragId (у каждого списка он свой) — берём id из события
        const from = dragId || ((_a = e.dataTransfer) == null ? void 0 : _a.getData("text/plain")) || "";
        if (from && from !== d.id)
          void this.moveDict(from, d.id);
        dragId = null;
      });
    }
  }
  /** Удалить личный словарь: файл с диска, строку из списка и из манифеста. */
  async removeDict(id: string) {
    await this.plugin.dict.deleteDict(id);
    this.plugin.localDicts = this.plugin.localDicts.filter((x) => x.id !== id);
    this.plugin.syncLocalManifest();
    await this.plugin.saveSettings();
    this.plugin.refreshPanel();
    this.refresh();
  }
  /** Переставить словарь fromId на место targetId и сохранить порядок. */
  async moveDict(fromId: string, targetId: string) {
    const from = this.plugin.localDicts.find((d) => d.id === fromId);
    const to = this.plugin.localDicts.find((d) => d.id === targetId);
    if (!from || !to)
      return;
    // файлы толковых и синонимических словарей устроены по-разному, одним флагом вид не сменить
    if ((from.kind === "syns") !== (to.kind === "syns")) {
      new Notice(t("locKindHint"));
      return;
    }
    const ids = this.plugin.localDicts.map((d) => d.id);
    const fi = ids.indexOf(fromId);
    const ti0 = ids.indexOf(targetId);
    if (fi < 0 || ti0 < 0)
      return;
    ids.splice(fi, 1);
    const ti = ids.indexOf(targetId);
    // тянем вниз — встаём ПОСЛЕ строки, на которую бросили; иначе обмен соседей ничего не делал
    ids.splice(fi < ti0 ? ti + 1 : ti, 0, fromId);
    const byId = new Map(this.plugin.localDicts.map((d) => [d.id, d]));
    this.plugin.localDicts = ids.map((id) => byId.get(id)).filter((d) => !!d);
    this.plugin.syncLocalManifest();
    await this.plugin.saveSettings();
    this.plugin.refreshPanel();
    this.refresh();
  }
  async importFiles(files: File[], kind: DictKind) {
    new Notice(t("noticeConverting"));
    await new Promise((r) => activeWindow.setTimeout(r, 30));
    let added = 0;
    let updated = 0;
    for (const file of files) {
      try {
        const conv = convertDsl(await file.arrayBuffer(), kind === "syns" ? "synonyms" : "definitions");
        if (conv.entries.size === 0)
          continue;
        const base = file.name.replace(/\.(dsl\.dz|dsl|dz)$/i, "");
        const name = conv.name && conv.name !== "DSL" ? conv.name : base;
        const kindKey = kind === "syns" ? "syns" : "defs";
        /*
         * Тот же словарь ввозят заново, чтобы обновить его, — значит и надо обновить, а не
         * завести второй. Раньше id всегда был новым, имена не сравнивались, и повторный
         * ввоз давал вторую строку и второй файл на диске. Ключ — имя и вид: имя берётся
         * из заголовка DSL и для одного файла всегда одно, а толковый и синонимический
         * словари с одним именем — разные вещи, у них и файлы устроены по-разному.
         * Переименованный в настройках словарь под ключ не попадёт, и это правильно:
         * имя — то, чем его различает пользователь.
         */
        const existing = this.plugin.localDicts.find(
          (d) => d.name === name && (d.kind === "syns" ? "syns" : "defs") === kindKey
        );
        const id = existing ? existing.id : "ld" + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
        const words = await this.plugin.dict.importDict(id, name, conv.entries, kind);
        if (existing) {
          existing.words = words;
          // importDict включает словарь; выключенный пользователем таким не поднимаем
          if (!existing.enabled)
            this.plugin.dict.setEnabled(id, false);
          updated++;
        } else {
          this.plugin.localDicts.push({ id, name, words, enabled: true, kind: kindKey });
          added++;
        }
        this.plugin.syncLocalManifest();
        await this.plugin.saveSettings();
      } catch (e) {
        console.error("Russian Rhymes: DSL import failed", file.name, e);
      }
    }
    if (added + updated === 0) {
      new Notice(t("noticeBadDsl"));
      return;
    }
    if (updated > 0)
      new Notice(t("noticeDictUpdated") + updated);
    await this.plugin.saveSettings();
    this.plugin.refreshPanel();
    this.refresh();
  }
};
export default RussianRhymesPlugin;
