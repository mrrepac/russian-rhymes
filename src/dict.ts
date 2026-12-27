import { indexPhrases, type PhraseIndex } from "./multi";
import type { Article, Reading } from "./wiki";
import { installedVersion, installUpdate, planUpdate } from "./dictUpdates";
import type { UpdatePlan } from "./dictUpdates";
import { normalizePath, requestUrl } from "obsidian";
import type { App } from "obsidian";
import { gzip as gzip_1, ungzip as ungzip_1 } from "pako";
import {
  CLITICS, CONSON_MIN, PERSONAL, RHYME_MIN, UNSTRESSED, alliterationPrefix, countSyllables, depthSimilarity, encodeKey, keyClass, looksSameRoot, preSupport,
  joinCodes, prefixVerbPair, rhymeKey,
  supportOf, supportSimilarity, tailSimilarity, tierOf, vowelsCompatible, wordScore
} from "./phonetics";
import { CHARACTERS } from "./characters";

/*
 * Типы домена. Восстановлены из рукописных исходников 1.0.0 (тег в истории) — их
 * стёрла компиляция, а не автор, поэтому выдумывать заново не нужно.
 */
export type DictStatus = "idle" | "loading" | "ready" | "missing" | "error";
export type DictKind = "defs" | "syns";
/** Распакованный шард: весь текст плюс смещения начала строк для двоичного поиска. */
export interface TextIndex {
  text: string;
  offsets: Uint32Array;
}
/** Личный словарь пользователя, как он записан в data.json. */
export interface LocalDict {
  id: string;
  name: string;
  words: number;
  enabled: boolean; // тумблер в настройках: показывать ли словарь в выдаче (без удаления файла)
  kind: DictKind;
}
/** Он же, но загруженный в память. */
interface LocalIndex {
  name: string;
  idx: TextIndex;
  enabled: boolean;
  kind: DictKind;
}
/** Индекс блочного шарда: первый ключ, смещение и сжатая длина каждого блока. */
interface BlockIndex {
  keys: string[];
  offsets: number[];
  lengths: number[];
}
/** Пулы генератора-пасхалки: по части речи — массив слоёв (0 базовый, 1 частотный). */
interface GenPools {
  n: string[][];
  v: string[][];
  a: string[][];
}
export type GenCat = "n" | "v" | "a" | "char";
/** Ударный вариант слова: где ударение, насколько частотен, какая часть речи. */
export interface StressVariant {
  s: number; // индекс ударной гласной
  f: number; // частотный бакет 0..9
  p: string; // часть речи: n/v/a/d/x
}
/** Слово в выдаче рифм. */
export interface RhymeEntry {
  word: string;
  s: number;
  f: number;
  p: string;
  syl: number;
  exact: boolean; // хвост звучит так же и совпала опорная согласная — точная (богатая) рифма
  score?: number; // сходство звучания с запросом, 0…1 (tailSimilarity с поправкой на опору)
  rank?: number; // вес внутри ступени звучания: частота плюс глубина рифмы и поправка на части речи
}
/**
 * Всё, что звучит похоже, за один проход: рифмы (точные и близкие), созвучия, ассонансы
 * и составные рифмы — слово с безударным словом после него (не́бо → мне́ бы).
 */
export interface Sounds {
  rhymes: RhymeEntry[];
  conson: RhymeEntry[];
  asson: RhymeEntry[];
  compound: RhymeEntry[];
}
export interface DefExample {
  text: string;
  ref?: string; // источник цитаты: автор, произведение
}
export interface DefSense {
  synonyms?: string[];
  gloss: string; // толкование
  examples?: DefExample[];
}
export interface DefGroup {
  pos: string; // «сущ.», «гл.»… или "" (у личных словарей — имя словаря)
  senses: DefSense[];
  wiki?: boolean; // группа из Викисловаря: панель подписывает её отдельно
}
export interface Definitions {
  lemma: string; // слово, чьи значения показаны (после редиректа форма→лемма)
  etymology?: string; // происхождение слова (только Викисловарь)
  groups: DefGroup[];
  // те же группы по источникам: Викисловарь отдельно от личных словарей. Нужны,
  // чтобы статья формы не затирала статью леммы (см. definitionsFor)
  wiki?: DefGroup[];
  local?: DefGroup[];
}
/** Разобранная статья Викисловаря: происхождение и группы значений. */
interface WikiRecord {
  etymology?: string;
  groups: DefGroup[];
}
/** Строка манифеста личных словарей: что грузить и в каком порядке. Счётчик слов живёт в настройках. */
type ManifestEntry = Pick<LocalDict, "id" | "name" | "enabled" | "kind">;
export interface FormRow {
  label: string; // грамматическая метка: «Р. ед.», «прош. м.», «наст. 1л. ед.»
  form: string; // форма с ударением
}
export interface Forms {
  lemma: string | null; // не null, если формы взяты у леммы формы
  rows: FormRow[];
}
export interface StringList {
  lemma: string | null;
  items: string[];
}
export interface Synonyms {
  lemma: string | null; // не null, если ряды взяты у леммы, а не у самой формы
  groups: string[][];
  labels?: string[];
}
export interface PhraseItem {
  phrase: string;
  gloss: string;
}
export interface Phrases {
  lemma: string | null;
  items: PhraseItem[];
}
export interface TranslationGroup {
  pos: string;
  words: string[];
}
export interface Translations {
  groups: TranslationGroup[];
}
/**
 * Из чего состоит словарь. Один список на три задачи: по нему идёт загрузка, по нему же
 * настройки показывают, что лежит на диске, и по нему считается, о чём предупредить.
 * Раньше набор имён жил внутри doLoad, и узнать со стороны, каких файлов не хватает,
 * было неоткуда — оборванная закачка давала рабочую на вид панель без значений.
 */
export interface ShardSpec {
  name: string; // ключ шарда: по нему настройки берут название
  variants: string[][]; // годные наборы файлов по убыванию предпочтения (блоки, целый файл)
  required?: boolean; // без него панель не работает вовсе
  heavy?: boolean; // вторая волна: грузится по требованию, а не при старте
  load?: (raw: string) => void; // куда девать распакованный текст; нет — грузится отдельно
}
/** Строка инвентаря: что этот шард даёт и лежит ли он на диске. */
export interface ShardInfo {
  name: string;
  present: boolean;
  broken: boolean; // файл на месте, но не распаковался
  size: number; // байты на диске
  required: boolean;
  files: string[]; // какие файлы нашлись (или каких ждали, если не нашлись)
}
/** Итог закачки: сколько файлов в списке и какие не дошли. */
export interface DownloadReport {
  total: number;
  failed: string[];
}
/** Ряды из личного словаря синонимов — своим блоком во вкладке «Ассоциации». */
export interface LocalSynDict {
  id: string;
  name: string;
  lemma: string | null;
  groups: string[][];
}

const DEF_GS = "";
const DEF_US = "";
const DEF_RS = "";
const DEF_FS = "";
// сколько распакованных блоков держим про запас: блок ~64 тыс. знаков, шесть штук —
// меньше мегабайта, и подряд идущие слова обычно попадают в уже прочитанный
const BLOCK_CACHE = 6;
// шарды второй волны: формы и толкования, 360 МБ из ~500 МБ всего словаря
const WIKI_EXTRAS = new Set(["grammar", "styles", "relations", "homophones", "senses", "pronunciation"]);
const HEAVY_SHARDS = ["forms", "definitions", "senses", "pronunciation"];
export type Pronunciation = [stress: number, ipa: string, plural: number, audio: [string, string] | null];
function buildIndex(text: string): TextIndex {
  let count = 1;
  for (let i = 0; i < text.length; i++)
    if (text.charCodeAt(i) === 10)
      count++;
  const offsets = new Uint32Array(count);
  let n = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10)
      offsets[n++] = i + 1;
  }
  return { text, offsets };
}
function findLine(idx: TextIndex, prefix: string): string | null {
  const { text, offsets } = idx;
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo <= hi) {
    const mid = lo + hi >> 1;
    const start = offsets[mid];
    if (text.startsWith(prefix, start)) {
      const nl = text.indexOf("\n", start);
      return text.slice(start, nl < 0 ? text.length : nl);
    }
    const probe = text.slice(start, Math.min(start + prefix.length, text.length));
    if (probe < prefix)
      lo = mid + 1;
    else
      hi = mid - 1;
  }
  return null;
}
const RhymeDict = class {
  grammar: TextIndex | null = null;
  relations: TextIndex | null = null;
  senses: TextIndex | null = null;
  pronunciation: TextIndex | null = null;
  homophones: TextIndex | null = null;
  styles: TextIndex | null = null;
  app: App;
  pluginDir: string;
  localDir: string;
  mainDir: string;
  activeDictDir: string;
  status: DictStatus;
  heavyStatus: DictStatus;
  loading: Promise<void> | null;
  loadingHeavy: Promise<void> | null;
  words: TextIndex | null;
  rhymes: TextIndex | null;
  syns: TextIndex | null;
  ants: TextIndex | null;
  assoc: TextIndex | null;
  hyper: TextIndex | null;
  hypo: TextIndex | null;
  related: TextIndex | null;
  idioms: TextIndex | null;
  proverbs: TextIndex | null;
  metagrams: TextIndex | null;
  anagrams: TextIndex | null;
  formsIdx: TextIndex | null;
  defs: TextIndex | null;
  lemmas: TextIndex | null;
  phrasesIdx: TextIndex | null;
  private phraseIndex: Promise<PhraseIndex> | null = null;
  multiIndex() {
    return this.phraseIndex ?? (this.phraseIndex = indexPhrases(this));
  }
  sentiment: TextIndex | null;
  semantics: TextIndex | null;
  translations: TextIndex | null;
  translationsRuEn: TextIndex | null;
  gen: GenPools | null;
  chars: string[];
  yoMap: Map<string, string>;
  local: Map<string, LocalIndex>;
  localBad: Set<string>;
  manifest: ManifestEntry[];
  localOrder: string[];
  blocks: Map<string, BlockIndex>;
  blockCache: Map<string, string>;
  rhymeCodes: Uint8Array[] | null;
  rhymeClass: Map<string, number[]> | null;
  rhymeKeyEnd: Uint32Array | null;
  soundCache: { key: string; res: Sounds } | null;
  missingShards: string[];
  badShards: Set<string>;
  inventoryCache: ShardInfo[] | null;

  constructor(app: App, pluginDir: string) {
    this.app = app;
    this.pluginDir = pluginDir;
    // папка личных словарей внутри хранилища; пусто — старое место, рядом с плагином
    this.localDir = "";
    // то же для основного словаря: синхронизация не носит подпапки плагина, поэтому
    // словарь в папке плагина приходится качать на каждом устройстве заново. Папка внутри
    // хранилища едет как обычные файлы — и докачка на втором устройстве не нужна вовсе.
    this.mainDir = "";
    // где файлы лежат на самом деле — определяется при загрузке, см. resolveDictDir.
    // Пусто до первого чтения; конструктор намеренно не зовёт normalizePath — класс
    // поднимают из бандла в тестах, и лишняя зависимость в конструкторе всё ломает
    this.activeDictDir = "";
    this.status = "idle";
    this.words = null;
    this.rhymes = null;
    this.syns = null;
    this.ants = null;
    this.assoc = null;
    this.hyper = null;
    this.hypo = null;
    this.related = null;
    this.idioms = null;
    this.proverbs = null;
    this.metagrams = null;
    this.anagrams = null;
    this.formsIdx = null;
    this.defs = null;
    // пулы генератора-пасхалки: по каждой части речи — массив слоёв (0 базовая, 1 частотная);
    // перс — хардкод (без повторов), слои к нему не применяются
    this.gen = null;
    this.chars = [...new Set(CHARACTERS)];
    this.lemmas = null;
    this.phrasesIdx = null;
    // пометы КартаСлов: тональность (светлое/тёмное/нейтральное) и смысловая категория.
    // Оба шарда — «слово\tодин код», оба необязательные: без них просто нет двух фильтров
    this.sentiment = null;
    this.semantics = null;
    // отдельный англо-русский индекс FreeDict: к русской фонетике не примешивается
    this.translations = null;
    // обратный индекс из того же набора: русское слово -> английские заголовки
    this.translationsRuEn = null;
    // ёфикация ввода: е-написание -> однозначная ё-версия (карта из build-yomap, безопасные пары)
    this.yoMap = /* @__PURE__ */ new Map();
    // личные толковые словари пользователя (DSL): каждый — свой файл local-<id>.txt.gz.
    // Порядок localOrder задаётся манифестом из настроек и определяет порядок групп
    // во вкладке «Значение» (после Викисловаря). enabled — тумблер видимости в выдаче:
    // отключённый словарь остаётся в памяти и на диске, но не даёт групп значений.
    this.local = /* @__PURE__ */ new Map();
    // id личных словарей, чей файл на месте, но не распаковался: удалять такое нельзя,
    // а показывать число слов из настроек — врать, будто словарь работает
    this.localBad = /* @__PURE__ */ new Set();
    // чего не хватило при загрузке и что лежит битым: без этого недостающий шард молча
    // превращался в пустую вкладку, а причину нельзя было увидеть нигде
    this.missingShards = [];
    this.badShards = /* @__PURE__ */ new Set();
    // что нашлось на диске в прошлый раз; сбрасывается при закачке, переезде и перезагрузке
    this.inventoryCache = null;
    this.manifest = [];
    this.localOrder = [];
    this.loading = null;
    // вторая волна: formsIdx и defs держат ~360 МБ из ~500 МБ всего словаря (кириллица
    // в строке V8 — 2 байта на символ), а нужны только во вкладке «Значение». Грузятся
    // при первом её открытии, иначе телефон не пережил бы старт.
    this.heavyStatus = "idle";
    this.loadingHeavy = null;
    // блочные шарды: <шард>.blk.gz — склеенные независимые gzip-члены, <шард>.blkidx.gz —
    // первый ключ и смещение каждого блока. В памяти только индекс (десятки КБ), сам блок
    // тянется Range-запросом по требованию. Пусто — читаем шард по-старому, целиком.
    this.blocks = /* @__PURE__ */ new Map();
    this.blockCache = /* @__PURE__ */ new Map();
    // предпосчёт для soundsFor: звуки каждого рифм-ключа, ключи по классам и позиция таба
    // (конца ключа). Строится лениво один раз; иначе ~120k ключей разбирались бы на
    // КАЖДЫЙ показ слова и клик по гласной — фриз главного потока.
    this.rhymeCodes = null;
    this.rhymeClass = null;
    this.rhymeKeyEnd = null;
    this.soundCache = null;
  }
  /** Ленивая загрузка; повторные вызовы ждут один и тот же промис. */
  load() {
    if (this.loading !== null)
      return this.loading;
    this.loading = this.doLoad().catch((e) => {
      if (this.status === "loading")
        this.status = "error";
      console.error("Russian Rhymes: dictionary load failed", e);
    });
    return this.loading;
  }
  /**
   * Приехала ли вторая волна. Блочный шард ждать не надо: его индекс приезжает с первой
   * волной, а сами данные читаются с диска по кускам.
   */
  heavyReady() {
    return this.heavyStatus === "ready" || this.hasBlocks("forms") && this.hasBlocks("definitions");
  }
  /** Читается ли шард блоками с диска (вместо загрузки целиком в память). */
  hasBlocks(name: string) {
    return this.blocks.has(name);
  }
  /**
   * Загрузить индекс блоков шарда и убедиться, что Range-чтение тут работает: без него
   * пришёл бы весь файл целиком, что как раз и надо избежать. Не получилось — шард
   * останется на старом пути (грузится в память), поэтому молча выходим.
   */
  async loadBlockIndex(name: string) {
    const raw = await this.readGzPath(this.dictPath(`${name}.blkidx.gz`));
    if (raw === null)
      return;
    const keys = [];
    const offsets = [];
    const lengths = [];
    for (const line of raw.split("\n")) {
      if (!line)
        continue;
      const a = line.indexOf("	");
      const b = line.indexOf("	", a + 1);
      if (a < 0 || b < 0)
        continue;
      keys.push(line.slice(0, a));
      offsets.push(+line.slice(a + 1, b));
      lengths.push(+line.slice(b + 1));
    }
    if (keys.length === 0)
      return;
    this.blocks.set(name, { keys, offsets, lengths });
    // проверяем на самом первом блоке: если Range не поддержан, придёт файл целиком
    const probe = await this.readRange(name, 0);
    if (probe === null) {
      this.blocks.delete(name);
      console.warn(`Russian Rhymes: ${name}.blk.gz — чтение по Range недоступно, читаю шард целиком`);
    }
  }
  /** Сжатый кусок блока i — Range-запросом по ресурсному URL файла. */
  async readRange(name: string, i: number) {
    const bi = this.blocks.get(name);
    if (!bi)
      return null;
    const adapter = this.app.vault.adapter;
    if (typeof adapter.getResourcePath !== "function")
      return null;
    const path = this.dictPath(`${name}.blk.gz`);
    const from = bi.offsets[i], len = bi.lengths[i];
    try {
      const resp = await fetch(adapter.getResourcePath(path), {
        headers: { Range: `bytes=${from}-${from + len - 1}` }
      });
      const buf = await resp.arrayBuffer();
      // пришло не ровно столько, сколько просили — Range проигнорирован, блоками нельзя
      return buf.byteLength === len ? buf : null;
    } catch (e) {
      console.error(`Russian Rhymes: Range-чтение ${name} не удалось`, e);
      return null;
    }
  }
  /** Распакованный текст блока i, с кэшем на несколько последних. */
  async blockText(name: string, i: number) {
    const ck = name + ":" + i;
    const hit = this.blockCache.get(ck);
    if (hit !== void 0)
      return hit;
    const buf = await this.readRange(name, i);
    if (buf === null)
      return null;
    let text;
    try {
      text = new TextDecoder("utf-8").decode(ungzip_1(new Uint8Array(buf)));
    } catch (e) {
      console.error(`Russian Rhymes: блок ${ck} не распаковался`, e);
      return null;
    }
    this.blockCache.set(ck, text);
    // соседние слова часто попадают в один блок, но держать их все — снова та же память.
    // Map хранит порядок вставки, значит самый старый блок — первый ключ (итератор
    // с break, а не keys().next().value: тот типизирован как any и течёт дальше)
    if (this.blockCache.size > BLOCK_CACHE) {
      for (const oldest of this.blockCache.keys()) {
        this.blockCache.delete(oldest);
        break;
      }
    }
    return text;
  }
  /** Строка блочного шарда: находим нужный блок по индексу и ищем строку уже в нём. */
  async blockLine(name: string, prefix: string) {
    const bi = this.blocks.get(name);
    if (!bi)
      return null;
    // последний блок, чей первый ключ не больше искомого
    let lo = 0, hi = bi.keys.length - 1, found = -1;
    while (lo <= hi) {
      const mid = lo + hi >> 1;
      if (bi.keys[mid] <= prefix) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (found < 0)
      return null;
    const text = await this.blockText(name, found);
    return text === null ? null : findLine(buildIndex(text), prefix);
  }
  /** Строка шарда: из памяти, если он загружен целиком, иначе с диска по блокам. */
  async shardLine(name: string, idx: TextIndex | null, prefix: string) {
    return idx ? findLine(idx, prefix) : this.blockLine(name, prefix);
  }
  /** Загрузка второй волны; повторные вызовы ждут один и тот же промис. */
  loadHeavy() {
    if (this.loadingHeavy !== null)
      return this.loadingHeavy;
    this.loadingHeavy = this.doLoadHeavy().catch((e) => {
      this.heavyStatus = "error";
      console.error("Russian Rhymes: heavy dictionary load failed", e);
    });
    return this.loadingHeavy;
  }
  async doLoadHeavy() {
    await this.load();
    if (this.status !== "ready") {
      this.heavyStatus = "error";
      return;
    }
    this.heavyStatus = "loading";
    // объектами, а не парами: у массива пар TS выводит на элемент union «строка | функция»,
    // и name + ".txt.gz" ниже становится сложением строки с функцией
    const heavy = [
      { name: "forms", set: (i: TextIndex) => this.formsIdx = i },
      { name: "definitions", set: (i: TextIndex) => this.defs = i }
    ];
    for (const { name, set } of heavy) {
      // блочный шард в память не тянем — ради этого всё и затевалось
      if (this.hasBlocks(name))
        continue;
      // .blk.gz — обычный gzip (склейка членов), читается целиком не хуже .txt.gz.
      // Поэтому в релизе достаточно блочного файла: откат при отсутствии Range берёт его же
      let raw = await this.readGz(name + ".blk.gz");
      if (raw === null)
        raw = await this.readGz(name + ".txt.gz");
      if (raw !== null)
        set(buildIndex(raw));
    }
    this.heavyStatus = "ready";
  }
  /**
   * Состав словаря. Порядок — как в панели: сначала то, без чего она не работает,
   * потом вкладки, потом служебное. Шарды второй волны идут с blocks-вариантом первым:
   * блочная пара и есть то, что кладётся в релиз, а целый .txt.gz остался для старых
   * установок. load не задан там, где шард грузится не через buildIndex (вторая волна).
   */
  shardSpecs(): ShardSpec[] {
    return [
      // words и rhymes читает doLoad отдельно: без любого из них словарь считается
      // отсутствующим, поэтому решение принимается до разбора остальных файлов.
      // rhymes-v2 — ключи в звуках (см. transcribe). Старый rhymes.txt.gz с ключами по
      // буквам остаётся в релизе для прежних версий плагина: адрес словаря у всех один
      { name: "words", variants: [["words.txt.gz"]], required: true },
      { name: "rhymes", variants: [["rhymes-v2.txt.gz"]], required: true },
      { name: "forms", variants: [["forms.blk.gz", "forms.blkidx.gz"], ["forms.blk.gz"], ["forms.txt.gz"]], heavy: true },
      {
        name: "definitions",
        variants: [["definitions.blk.gz", "definitions.blkidx.gz"], ["definitions.blk.gz"], ["definitions.txt.gz"]],
        heavy: true
      },
      { name: "pronunciation", variants: [["pronunciation.blk.gz", "pronunciation.blkidx.gz"], ["pronunciation.blk.gz"]], heavy: true },
      { name: "senses", variants: [["senses.blk.gz", "senses.blkidx.gz"], ["senses.blk.gz"]], heavy: true },
      { name: "synonyms", variants: [["synonyms.txt.gz"]], load: (raw) => this.syns = buildIndex(raw) },
      { name: "antonyms", variants: [["antonyms.txt.gz"]], load: (raw) => this.ants = buildIndex(raw) },
      { name: "associations", variants: [["associations.txt.gz"]], load: (raw) => this.assoc = buildIndex(raw) },
      { name: "hypernyms", variants: [["hypernyms.txt.gz"]], load: (raw) => this.hyper = buildIndex(raw) },
      { name: "hyponyms", variants: [["hyponyms.txt.gz"]], load: (raw) => this.hypo = buildIndex(raw) },
      { name: "related", variants: [["related.txt.gz"]], load: (raw) => this.related = buildIndex(raw) },
      { name: "idioms", variants: [["idioms.txt.gz"]], load: (raw) => this.idioms = buildIndex(raw) },
      { name: "proverbs", variants: [["proverbs.txt.gz"]], load: (raw) => this.proverbs = buildIndex(raw) },
      { name: "metagrams", variants: [["metagrams.txt.gz"]], load: (raw) => this.metagrams = buildIndex(raw) },
      { name: "anagrams", variants: [["anagrams.txt.gz"]], load: (raw) => this.anagrams = buildIndex(raw) },
      { name: "lemmas", variants: [["lemmas.txt.gz"]], load: (raw) => this.lemmas = buildIndex(raw) },
      { name: "phrases", variants: [["phrases.txt.gz"]], load: (raw) => this.phrasesIdx = buildIndex(raw) },
      { name: "sentiment", variants: [["sentiment.txt.gz"]], load: (raw) => this.sentiment = buildIndex(raw) },
      { name: "semantics", variants: [["semantics.txt.gz"]], load: (raw) => this.semantics = buildIndex(raw) },
      { name: "translations", variants: [["translations.txt.gz"]], load: (raw) => this.translations = buildIndex(raw) },
      { name: "translationsRuEn", variants: [["translations-ru-en.txt.gz"]], load: (raw) => this.translationsRuEn = buildIndex(raw) },
      { name: "yo", variants: [["yo.txt.gz"]], load: (raw) => this.parseYo(raw) },
      { name: "styles", variants: [["styles.txt.gz"]], load: (raw) => this.styles = buildIndex(raw) },
      { name: "homophones", variants: [["homophones.txt.gz"]], load: (raw) => this.homophones = buildIndex(raw) },
      { name: "relations", variants: [["relations.txt.gz"]], load: (raw) => this.relations = buildIndex(raw) },
      { name: "grammar", variants: [["grammar.txt.gz"]], load: (raw) => this.grammar = buildIndex(raw) },
      { name: "generator", variants: [["generator.txt.gz"]], load: (raw) => this.gen = this.parseGenerator(raw) }
    ];
  }
  /**
   * Что из словаря реально лежит на диске. Загрузка недостающий шард пропускает молча —
   * и правильно делает, без пословиц словарь работает, — но тогда единственное место,
   * где видно недостачу, это вот этот список в настройках.
   */
  async inventory(refresh = false): Promise<ShardInfo[]> {
    /*
     * Двадцать шардов, до трёх наборов файлов у каждого, на файл — «есть?» и «сколько
     * весит?»: около полусотни обращений к диску. Панель зовёт инвентарь при каждой
     * отрисовке, если чего-то не хватает (а не хватает как раз у того, у кого оборвалась
     * закачка) — то есть на каждое слово. Список меняется
     * только от скачивания, переезда папки и перезагрузки словаря — там кэш и сбрасывается.
     */
    if (!refresh && this.inventoryCache)
      return this.inventoryCache;
    if (!this.activeDictDir)
      await this.resolveDictDir();
    const out: ShardInfo[] = [];
    for (const spec of this.shardSpecs()) {
      const info: ShardInfo = {
        name: spec.name,
        present: false,
        broken: this.badShards.has(spec.name),
        size: 0,
        required: !!spec.required,
        files: spec.variants[0]
      };
      for (const variant of spec.variants) {
        let size = 0, all = true;
        for (const file of variant) {
          const bytes = await this.fileSize(this.dictPath(file));
          if (bytes === null) {
            all = false;
            break;
          }
          size += bytes;
        }
        if (all) {
          info.present = true;
          info.size = size;
          info.files = variant;
          break;
        }
      }
      out.push(info);
    }
    this.inventoryCache = out;
    return out;
  }
  /** Забыть, что лежит на диске: файлы скачали, перенесли или перечитали. */
  invalidateInventory() {
    this.inventoryCache = null;
  }
  /** Размер файла или null, если файла нет. stat есть не у всякой заглушки — как и getResourcePath. */
  async fileSize(path: string) {
    const adapter = this.app.vault.adapter;
    if (!await adapter.exists(path))
      return null;
    if (typeof adapter.stat !== "function")
      return 0;
    const st = await adapter.stat(path);
    return st ? st.size : 0;
  }
  /** Имена шардов, которых не хватает: считается после загрузки, показывается в настройках. */
  async refreshMissing() {
    const inv = await this.inventory(true);
    // Старая база без дополнений полностью работоспособна.
    const extended = inv.some(s => WIKI_EXTRAS.has(s.name) && s.present);
    this.missingShards = inv.filter(s => s.broken || (!s.present && (extended || !WIKI_EXTRAS.has(s.name)))).map(s => s.name);
    return this.missingShards;
  }
  /** Ёфикация ввода: е-написание -> однозначная ё-версия. */
  parseYo(raw: string) {
    for (const line of raw.split("\n")) {
      const tab = line.indexOf("	");
      if (tab > 0)
        this.yoMap.set(line.slice(0, tab), line.slice(tab + 1));
    }
  }
  readGz(name: string) {
    // Битый шард можно снести — он качается заново по кнопке. Но НЕ когда словарь лежит
    // в хранилище: удаление уедет синхронизацией и убьёт исправную копию на другом
    // устройстве. Там просто сообщаем о поломке и оставляем файл на месте.
    return this.readGzPath(this.dictPath(name), !this.mainDir);
  }
  /**
   * Прочитать .gz. dropIfCorrupt — сносить ли файл, который не распаковался; так можно
   * поступать только с файлами основного словаря. Личный словарь ниоткуда не качается:
   * его собирают из .dsl минутами, а папка с ним едет синхронизацией — удаление уехало бы
   * и на второе устройство. Поэтому битый личный словарь остаётся лежать, а плагин о нём
   * говорит вслух (localBad).
   */
  async readGzPath(path: string, dropIfCorrupt = false) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const adapter = this.app.vault.adapter;
    if (!await adapter.exists(path))
      return null;
    const buf = await adapter.readBinary(path);
    try {
      return new TextDecoder("utf-8").decode(ungzip_1(new Uint8Array(buf)));
    } catch (e) {
      if (!dropIfCorrupt) {
        console.error(`Russian Rhymes: corrupt file ${name}, left in place`, e);
        return null;
      }
      console.error(`Russian Rhymes: corrupt shard ${name}, removing`, e);
      try {
        await adapter.remove(path);
      } catch {
        // не удалилось — не беда: файл всё равно перекачивается кнопкой
      }
      return null;
    }
  }
  async doLoad() {
    this.status = "loading";
    await this.resolveDictDir();
    const wordsRaw = await this.readGz("words.txt.gz");
    const rhymesRaw = await this.readGz("rhymes-v2.txt.gz");
    if (wordsRaw === null || rhymesRaw === null) {
      this.status = "missing";
      return;
    }
    this.phraseIndex = null;
    this.phrasesIdx = null;
    this.idioms = null;
    this.words = buildIndex(wordsRaw);
    this.yoMap.clear();
    this.rhymeCodes = null;
    this.rhymeClass = null;
    this.rhymeKeyEnd = null;
    this.soundCache = null;
    // индексы блочных шардов крошечные, берём их сразу: если они есть, вторая волна
    // этим шардам уже не нужна — читаем с диска
    this.blocks.clear();
    this.blockCache.clear();
    for (const name of HEAVY_SHARDS)
      await this.loadBlockIndex(name);
    // остальные шарды необязательны: без пословиц или анаграмм словарь работает, просто
    // без этой вкладки. Но файл, который лежит и не читается, — это поломка, а не «нет
    // такого раздела»: такой шард запоминаем, настройки показывают его отдельной строкой
    this.badShards.clear();
    this.grammar = null;
    this.relations = null;
    for (const name of ["senses","pronunciation"] as const) {
      this[name] = null;
      if (this.hasBlocks(name)) continue;
      const raw = await this.readGz(name + ".blk.gz");
      if (raw) this[name] = buildIndex(raw);
      else if (await this.fileSize(this.dictPath(name + ".blk.gz")) !== null) this.badShards.add(name);
    }
    this.homophones = null;
    this.styles = null;
    for (const spec of this.shardSpecs()) {
      if (spec.required || spec.heavy || !spec.load)
        continue;
      const file = spec.variants[0][0];
      const raw = await this.readGz(file);
      if (raw !== null)
        spec.load(raw);
      else if (await this.fileSize(this.dictPath(file)) !== null)
        this.badShards.add(spec.name);
    }
    this.rhymes = buildIndex(this.repairYoKeys(rhymesRaw));
    await this.relocateLocalDicts("");
    this.localBad.clear();
    for (const d of this.manifest) {
      let raw = await this.readGzPath(this.localFilePath(d.id));
      if (raw === null && this.localDir)
        raw = await this.readGzPath(this.legacyLocalPath(d.id));
      if (raw !== null)
        this.local.set(d.id, { name: d.name, idx: buildIndex(raw), enabled: d.enabled, kind: d.kind });
      else if (await this.localFileExists(d.id))
        this.localBad.add(d.id);
    }
    // «готов» словарь и с недостачей: без анаграмм он работает. Но чего именно не хватает,
    // теперь известно — и об этом говорят вслух, а не оставляют пустую вкладку без причины
    await this.refreshMissing();
    this.status = "ready";
  }
  /**
   * Куда класть личные словари. Папку плагина синхронизация не носит (в ней лежит и
   * 72 МБ основного словаря), поэтому на втором устройстве список словарей был, а самих
   * словарей не было. Папка внутри хранилища едет как обычные файлы.
   */
  setLocalDir(dir: string) {
    const clean = (dir != null ? dir : "").trim().replace(/^[/\\]+|[/\\]+$/g, "");
    this.localDir = clean ? normalizePath(clean) : "";
  }
  /** Папка основного словаря внутри хранилища; пусто — прежнее место в папке плагина. */
  setMainDir(dir: string) {
    const clean = (dir != null ? dir : "").trim().replace(/^[/\\]+|[/\\]+$/g, "");
    this.mainDir = clean ? normalizePath(clean) : "";
  }
  /** Куда словарь должен лечь по настройкам. */
  targetDictDir() {
    return this.mainDir || this.legacyDictDir();
  }
  /** Прежнее место — папка плагина. */
  legacyDictDir() {
    return normalizePath(`${this.pluginDir}/dict`);
  }
  /** Файл словаря там, где он реально нашёлся при загрузке (до неё — прежнее место). */
  dictPath(name: string) {
    return normalizePath(`${this.activeDictDir || this.legacyDictDir()}/${name}`);
  }
  /**
   * Где словарь лежит на самом деле: сначала папка из настроек, иначе прежнее место.
   * Так переезд можно не доводить до конца — плагин всё равно найдёт файлы.
   */
  async resolveDictDir() {
    const adapter = this.app.vault.adapter;
    for (const dir of [this.targetDictDir(), this.legacyDictDir()]) {
      if (await adapter.exists(normalizePath(`${dir}/words.txt.gz`))) {
        this.activeDictDir = dir;
        return;
      }
    }
    this.activeDictDir = this.targetDictDir();
  }
  /** Создать папку словаря по уровням (в хранилище её может не быть вовсе). */
  async ensureDictDir(dir: string) {
    const adapter = this.app.vault.adapter;
    let path = "";
    for (const part of dir.split("/")) {
      path = path ? `${path}/${part}` : part;
      if (!await adapter.exists(path))
        await adapter.mkdir(path);
    }
  }
  /**
   * Перенести файлы словаря в папку из настроек. Личные словари не трогаем — у них свой
   * переезд. Файл, который уже есть на новом месте, не перезаписываем. onProgress(готово,
   * всего, имя) — переезд идёт десятками мегабайт, без индикатора это выглядит зависанием.
   */
  async relocateDict(oldDir: string, onProgress?: (done: number, total: number, name: string) => void) {
    const adapter = this.app.vault.adapter;
    const dst = this.targetDictDir();
    if (!oldDir || oldDir === dst)
      return 0;
    let names = [];
    try {
      const listing = await adapter.list(oldDir);
      names = (listing.files || []).map((p) => p.split("/").pop());
    } catch {
      return 0;
    }
    names = names.filter((n) => /\.(txt|blk|blkidx)\.gz$/.test(n) && !n.startsWith("local-") || n === "files.json");
    if (names.length === 0)
      return 0;
    await this.ensureDictDir(dst);
    let moved = 0, done = 0;
    for (const n of names) {
      const from = normalizePath(`${oldDir}/${n}`);
      const to = normalizePath(`${dst}/${n}`);
      done++;
      if (onProgress)
        onProgress(done, names.length, n);
      if (from === to || await adapter.exists(to) || !await adapter.exists(from))
        continue;
      await adapter.writeBinary(to, await adapter.readBinary(from));
      try {
        await adapter.remove(from);
      } catch {
        // копия уже на новом месте; не снёсся старый файл — это не потеря данных
      }
      moved++;
    }
    this.activeDictDir = dst;
    this.invalidateInventory();
    return moved;
  }
  localFilePath(id: string) {
    return this.localDir ? normalizePath(`${this.localDir}/local-${id}.txt.gz`) : this.legacyLocalPath(id);
  }
  /** Прежнее место — внутри папки плагина. */
  legacyLocalPath(id: string) {
    return normalizePath(`${this.pluginDir}/dict/local-${id}.txt.gz`);
  }
  /** Файл словаря лежит на месте, но не читается — его надо ввозить из .dsl заново. */
  isLocalBroken(id: string) {
    return this.localBad.has(id);
  }
  /** Есть ли файл словаря на этом устройстве (список-то приезжает синхронизацией). */
  async localFileExists(id: string) {
    const adapter = this.app.vault.adapter;
    if (await adapter.exists(this.localFilePath(id)))
      return true;
    return this.localDir ? adapter.exists(this.legacyLocalPath(id)) : false;
  }
  /** Создать папку под личные словари (в хранилище или, если она не задана, в плагине). */
  async ensureLocalDir() {
    const adapter = this.app.vault.adapter;
    const dir = this.localDir || normalizePath(`${this.pluginDir}/dict`);
    let path = "";
    for (const part of dir.split("/")) {
      path = path ? `${path}/${part}` : part;
      if (!await adapter.exists(path))
        await adapter.mkdir(path);
    }
  }
  /**
   * Перенести файлы словарей из прежней папки в текущую: пустой oldDir — переезд со
   * старого места в плагине (разовая миграция при загрузке), иначе смена папки в настройках.
   * Если в новой папке файл уже есть, старый не трогаем — он там лишний, но и не потерян.
   */
  async relocateLocalDicts(oldDir: string) {
    const adapter = this.app.vault.adapter;
    let moved = 0;
    for (const d of this.manifest) {
      const src = oldDir ? normalizePath(`${oldDir}/local-${d.id}.txt.gz`) : this.legacyLocalPath(d.id);
      const dst = this.localFilePath(d.id);
      if (src === dst || await adapter.exists(dst) || !await adapter.exists(src))
        continue;
      await this.ensureLocalDir();
      await adapter.writeBinary(dst, await adapter.readBinary(src));
      try {
        await adapter.remove(src);
      } catch {
        // то же: словарь уже переехал, старый файл в худшем случае просто остался лежать
      }
      moved++;
    }
    return moved;
  }
  async localDictionary() {
    await this.resolveDictDir();
    const dir = this.activeDictDir;
    const adapter = this.app.vault.adapter;
    const installed = await adapter.exists(normalizePath(dir + "/words.txt.gz"));
    return { dir, installed, version: installed ? await installedVersion(adapter, dir) : "" };
  }
  async updatePlan(url: string) {
    const allowed = new Set(["rhymes.txt.gz"]);
    for (const spec of this.shardSpecs())
      for (const names of spec.variants)
        for (const name of names) allowed.add(name);
    await this.resolveDictDir();
    return planUpdate(this.app.vault.adapter, this.activeDictDir, url, allowed);
  }
  async downloadDict(baseUrl: string, onProgress?: (done: number, total: number, name: string) => void, checked?: UpdatePlan): Promise<DownloadReport> {
    const plan = checked ?? await this.updatePlan(baseUrl);
    if (plan.dir !== this.activeDictDir || plan.base !== baseUrl.trim().replace(/\/+$/, "") + "/")
      throw new Error("Dictionary location changed");
    await this.ensureDictDir(plan.dir);
    this.invalidateInventory();
    return installUpdate(this.app.vault.adapter, plan, (url, size) => this.fetchChunked(url, size), onProgress);
  }
  /**
   * Скачать файл, дробя на Range-куски (~3 МБ), чтобы мобильный requestUrl не держал
   * весь ответ в памяти (37 МБ одним куском роняют Obsidian на телефоне). Если сервер
   * игнорирует Range (вернул весь файл первым куском) — используем как есть.
   */
  async fetchChunked(url: string, size: number) {
    const CHUNK = 3 * 1024 * 1024;
    if (size <= CHUNK)
      return (await requestUrl({ url })).arrayBuffer;
    const out = new Uint8Array(size);
    let off = 0;
    while (off < size) {
      const end = Math.min(off + CHUNK, size) - 1;
      const resp = await requestUrl({ url, headers: { Range: `bytes=${off}-${end}` } });
      const chunk = new Uint8Array(resp.arrayBuffer);
      if (chunk.length === 0)
        throw new Error(`empty chunk at ${off} for ${url}`);
      if (resp.status === 200 && chunk.length >= size)
        return resp.arrayBuffer;
      out.set(chunk.subarray(0, Math.min(chunk.length, size - off)), off);
      off += chunk.length;
    }
    return out.buffer;
  }
  /** Перечитать словарь после скачивания (сброс кэша загрузки). */
  async reloadAfterDownload() {
    this.status = "idle";
    this.loading = null;
    this.invalidateInventory();
    // вторую волну тоже перечитать: докачанные formsIdx/defs иначе остались бы пустыми
    this.heavyStatus = "idle";
    this.loadingHeavy = null;
    this.formsIdx = null;
    this.defs = null;
    this.blocks.clear();
    this.blockCache.clear();
    this.yoMap.clear();
    await this.load();
  }
  /** Разбор generator.txt.gz: секции «#n»/«#v»/«#a», строки «слово\tслой». */
  parseGenerator(raw: string) {
    const g: GenPools = { n: [], v: [], a: [] };
    let cur = null;
    for (const line of raw.split("\n")) {
      if (line === "#n")
        cur = g.n;
      else if (line === "#v")
        cur = g.v;
      else if (line === "#a")
        cur = g.a;
      else if (line && cur) {
        const tab = line.indexOf("	");
        if (tab < 0)
          continue;
        const tier = +line.slice(tab + 1);
        if (!Number.isInteger(tier) || tier < 0 || tier > 32)
          continue;
        while (cur.length <= tier)
          cur.push([]);
        cur[tier].push(line.slice(0, tab));
      }
    }
    return g;
  }
  /** Объединённый пул слов для генератора по выбранным категориям и слоям (без повторов).
   * Перемешивание и «мешок без повторов» — на стороне view. */
  generatorPool(cats: GenCat[], tiers: number[]) {
    const out = [];
    for (const c of cats) {
      if (c === "char")
        out.push(...this.chars);
      else if (this.gen) {
        for (const t2 of tiers)
          if (this.gen[c][t2])
            out.push(...this.gen[c][t2]);
      }
    }
    return [...new Set(out)];
  }
  /**
   * Манифест личных словарей из настроек: задаёт, какие файлы грузить и в каком
   * порядке показывать. Вызывать до load(); повторный вызов синхронизирует порядок
   * и имена уже загруженных индексов.
   */
  setLocalManifest(dicts: LocalDict[]) {
    this.manifest = dicts.map((d) => ({ id: d.id, name: d.name, enabled: d.enabled, kind: d.kind === "syns" ? "syns" : "defs" }));
    this.localOrder = dicts.map((d) => d.id);
    for (const d of dicts) {
      const e = this.local.get(d.id);
      if (e) {
        e.name = d.name;
        e.enabled = d.enabled;
        e.kind = d.kind === "syns" ? "syns" : "defs";
      }
    }
  }
  /** Включить/отключить личный словарь в выдаче (файл и индекс остаются загруженными). */
  setEnabled(id: string, enabled: boolean) {
    const e = this.local.get(id);
    if (e)
      e.enabled = enabled;
    const m = this.manifest.find((x) => x.id === id);
    if (m)
      m.enabled = enabled;
  }
  /** Добавить/заменить личный словарь: записать файл, построить индекс, встать в конец порядка. */
  async importDict(id: string, name: string, entries: Map<string, string[]>, kind: DictKind) {
    const lines = [];
    for (const [w, g] of entries)
      lines.push(`${w}	${g.join("|")}`);
    lines.sort();
    const raw = lines.join("\n");
    const adapter = this.app.vault.adapter;
    await this.ensureLocalDir();
    const gz = gzip_1(raw);
    await adapter.writeBinary(this.localFilePath(id), gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength));
    this.local.set(id, { name, idx: buildIndex(raw), enabled: true, kind: kind === "syns" ? "syns" : "defs" });
    this.localBad.delete(id);
    if (!this.localOrder.includes(id))
      this.localOrder.push(id);
    return entries.size;
  }
  /** Удалить личный словарь (файл + индекс + место в порядке). */
  async deleteDict(id: string) {
    const adapter = this.app.vault.adapter;
    for (const path of [this.localFilePath(id), this.legacyLocalPath(id)]) {
      if (await adapter.exists(path))
        await adapter.remove(path);
    }
    this.local.delete(id);
    this.localBad.delete(id);
    this.localOrder = this.localOrder.filter((x) => x !== id);
  }
  /** Переименовать личный словарь (имя — подпись группы во вкладке «Значение»). */
  renameDict(id: string, name: string) {
    const e = this.local.get(id);
    if (e)
      e.name = name;
  }
  /** Леммы словоформы по словарю Зализняка («разуму» -> [разум]). */
  lemmasOf(word: string) {
    if (!this.lemmas)
      return [];
    const line = findLine(this.lemmas, word + "\t") ??
      (word.includes("ё") && findLine(this.lemmas, word.replace(/ё/g, "е") + "\t"));
    return line ? line.slice(word.length + 1).split(",") : [];
  }
  /**
   * Помета из шарда вида «слово\tодин код»: сначала по самому слову, потом по лемме.
   * Лемма тут решает всё: КартаСлов размечает начальную форму, а в выдаче стоят словоформы —
   * без обращения к лемме размечено 8% списка рифм, с ней 40%. Своя помета важнее лемминой
   * («пирога» — лодка, хотя лемма «пирог» — еда).
   */
  traitOf(idx: TextIndex | null, word: string): string {
    if (!idx)
      return "";
    const at = (w: string) => {
      const line = findLine(idx, w + "	");
      return line ? line.slice(w.length + 1) : "";
    };
    const own = at(word);
    if (own)
      return own;
    for (const lm of this.lemmasOf(word).slice(0, 2)) {
      const viaLemma = at(lm);
      if (viaLemma)
        return viaLemma;
    }
    return "";
  }
  // Индекс слова без перехода к лемме. Ударения леммы и формы могут отличаться.
  valueAt(index: TextIndex | null, word: string) {
    return index ? findLine(index, word + "\t")?.slice(word.length + 1) || "" : "";
  }
  grammarOf(entry: Pick<RhymeEntry, "word" | "p" | "s">) {
    const masks: number[] = [];
    if (!this.grammar || !["n","v","a"].includes(entry.p)) return masks;
    const word = entry.word.split(" ", 1)[0];
    const append = (w: string) => {
      const text = this.valueAt(this.grammar, w);
      if (!text) return;
      for (const row of text.split("|")) {
        if (row[0] !== entry.p) continue;
        const [stress, code] = row.slice(1).split(":");
        if (w === word && +stress >= 0 && +stress !== entry.s) continue;
        masks.push(parseInt(code, 36));
      }
    };
    append(word);
    if (!masks.length) for (const lm of this.lemmasOf(word).slice(0, 2)) append(lm);
    return masks;
  }
  stylesOf(word: string, stress: number) {
    word = word.split(" ", 1)[0];
    const own = this.valueAt(this.styles, word);
    let rows = own;
    if (!rows) for (const lemma of this.lemmasOf(word).slice(0,2)) {
      rows = this.valueAt(this.styles, lemma);
      if (rows) break;
    }
    if (!rows) return 0;
    let mask = 0;
    for (const row of rows.split("|")) {
      const [s, flags] = row.split(":");
      if (!own || +s < 0 || +s === stress) mask |= +flags;
    }
    return mask;
  }
  /** Тональность слова: p светлое, n тёмное, u нейтральное, "" — не размечено. */
  sentimentOf(word: string) {
    return this.traitOf(this.sentiment, word);
  }
  /** Смысловая категория слова: код из SEM_KEYS, "" — не размечено. */
  semanticsOf(word: string) {
    return this.traitOf(this.semantics, word);
  }
  /** Простой формат личных DSL-словарей: "POS:толк1;толк2|POS:…" (без примеров/этимологии). */
  parseLocalGroups(rec: string): DefGroup[] {
    return rec.split("|").map((g) => {
      const colon = g.indexOf(":");
      const pos = colon > 0 ? g.slice(0, colon) : "";
      const senses = g.slice(colon + 1).split(";").map((gloss) => ({ gloss }));
      return { pos, senses };
    });
  }
  /** Богатая статья Викисловаря: этимология + группы с примерами (см. build-definitions.mjs). */
  parseWikiRecord(rec: string): WikiRecord {
    const parts = rec.split(DEF_GS);
    const etymology = parts[0] || "";
    const groups = [];
    for (const gp of parts.slice(1)) {
      const seg = gp.split(DEF_US);
      const pos = seg[0];
      const senses = seg.slice(1).map((s) => {
        const chunks = s.split(DEF_RS);
        const examples = chunks.slice(1).map((e) => {
          const fs = e.indexOf(DEF_FS);
          return fs >= 0 ? { text: e.slice(0, fs), ref: e.slice(fs + 1) } : { text: e };
        });
        return examples.length ? { gloss: chunks[0], examples } : { gloss: chunks[0] };
      });
      groups.push({ pos, senses, wiki: true });
    }
    return { etymology, groups };
  }
  /** Группы личных толковых словарей для слова — в порядке localOrder, каждая подписана именем словаря. */
  localDefGroups(word: string): DefGroup[] {
    const out = [];
    for (const id of this.localOrder) {
      const e = this.local.get(id);
      if (!e || !e.enabled || e.kind === "syns")
        continue;
      const line = findLine(e.idx, word + "	");
      if (!line)
        continue;
      for (const g of this.parseLocalGroups(line.slice(word.length + 1))) {
        out.push({ pos: e.name, senses: g.senses });
      }
    }
    return out;
  }
  /**
   * Статья толкового словаря по точному слову: сначала Викисловарь
   * (с form_of-редиректом), затем личные DSL в заданном пользователем порядке.
   */
  async defArticle(word: string) {
    const localGroups = this.localDefGroups(word);
    let lemma = word;
    let mainGroups: DefGroup[] = [];
    let etymology = "";
    if (this.defs || this.hasBlocks("definitions")) {
      let line = await this.shardLine("definitions", this.defs, lemma + "	");
      if (line && line[lemma.length + 1] === ">") {
        lemma = line.slice(lemma.length + 2);
        line = await this.shardLine("definitions", this.defs, lemma + "	");
      }
      if (line) {
        const rec = line.slice(lemma.length + 1);
        if (!rec.startsWith(">")) {
          const parsed = this.parseWikiRecord(rec);
          etymology = parsed.etymology;
          mainGroups = parsed.groups;
        }
      }
    }
    const groups = [...mainGroups, ...localGroups].slice(0, 20);
    if (groups.length === 0)
      return null;
    return {
      lemma: localGroups.length > 0 && mainGroups.length === 0 ? word : lemma,
      etymology: etymology || void 0,
      groups,
      wiki: mainGroups,
      local: localGroups
    };
  }
  /**
   * Толкования: статья Викисловаря всегда идёт первой. Если у самой формы её нет
   * («шнурки», «юмора»), берём статью леммы — иначе «Значение» показывало бы одни
   * личные словари, у которых форма нашлась как отдельное заглавное слово.
   */
  async definitionsFor(word: string): Promise<Definitions | null> {
    const own = await this.defArticle(word);
    if (own && own.wiki.length > 0)
      return own;
    const names: string[] = [];
    const groups = [];
    const wiki = [];
    let etymology = own ? own.etymology : void 0;
    for (const lm of this.lemmasOf(word).slice(0, 2)) {
      const d = await this.defArticle(lm);
      if (d && !names.includes(d.lemma)) {
        names.push(d.lemma);
        groups.push(...d.groups);
        wiki.push(...d.wiki);
        if (!etymology && d.etymology)
          etymology = d.etymology;
      }
    }
    if (own) {
      // статьи личных словарей по самой форме — после статьи леммы и без повторов словарей
      const seen = new Set(groups.map((g) => g.pos));
      for (const g of own.local)
        if (!seen.has(g.pos))
          groups.push(g);
    }
    if (groups.length === 0)
      return null;
    return {
      lemma: names.length ? names.join(", ") : own.lemma,
      etymology,
      groups: groups.slice(0, 8),
      wiki,
      local: own ? own.local : []
    };
  }
  /**
   * Звуки каждого рифм-ключа и ключи по классам (ударная гласная + число заударных
   * слогов). Рифмуются только ключи одного класса, так что запрос выравнивается
   * с несколькими тысячами ключей, а не со всеми ~120 тыс.
   */
  buildRhymeIndex() {
    const idx = this.rhymes;
    const byClass = new Map<string, number[]>();
    this.rhymeClass = byClass;
    if (!idx) {
      this.rhymeCodes = [];
      this.rhymeKeyEnd = new Uint32Array(0);
      return;
    }
    const { text, offsets } = idx;
    const n = offsets.length;
    const codes = new Array<Uint8Array>(n);
    const ends = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      const start = offsets[i];
      const lineEnd = i + 1 < n ? offsets[i + 1] - 1 : text.length;
      let tab = text.indexOf("	", start);
      if (tab < 0 || tab > lineEnd)
        tab = -1;
      ends[i] = tab < 0 ? 0 : tab;
      codes[i] = tab < 0 ? new Uint8Array(0) : encodeKey(text.slice(start, tab));
      const cls = keyClass(codes[i]);
      if (!cls)
        continue;
      let list = byClass.get(cls);
      if (!list)
        byClass.set(cls, list = []);
      list.push(i);
    }
    this.rhymeCodes = codes;
    this.rhymeKeyEnd = ends;
  }
  /**
   * Рифмы, созвучия и ассонансы к слову за один проход по ключам его класса. Каждый ключ
   * выравнивается с хвостом запроса (tailSimilarity); у кандидатов в рифмы и у открытых
   * хвостов (рука, окно) сверяется ещё опорная согласная каждого слова — она решает,
   * точная рифма или близкая, а у открытого хвоста — рифма или только созвучие.
   * Последний ответ кэшируется: панель спрашивает rhymesFor и assonancesFor подряд.
   */
  soundsFor(word: string, s: number): Sounds {
    const cacheKey = word + "	" + s;
    if (this.soundCache && this.soundCache.key === cacheKey)
      return this.soundCache.res;
    const res: Sounds = { rhymes: [], conson: [], asson: [], compound: [] };
    if (!this.rhymes)
      return res;
    if (!this.rhymeCodes || !this.rhymeClass || !this.rhymeKeyEnd)
      this.buildRhymeIndex();
    const { key, support } = rhymeKey(word, s);
    const q = encodeKey(key);
    const keys = this.rhymeClass.get(keyClass(q)) ?? [];
    const open = q.length === 1;
    const qSyl = countSyllables(word);
    const qVerb = this.isVerb(word);
    const qPos = this.lookup(word)?.find((v) => v.s === s)?.p ?? "";
    const qPre = preSupport(word, s);
    const { text } = this.rhymes;
    const codes = this.rhymeCodes, ends = this.rhymeKeyEnd;
    const CAP = 2e3;
    /*
     * Вес рифмы внутри ступени звучания — частота (0…8) с поправками. Глубина (совпавшие
     * звуки левее опоры: доро́га/поро́га глубже доро́га/стро́го) даёт до полутора ступеней
     * частоты, части речи — половину ступени: глагол с глаголом и прилагательное с
     * прилагательным рифмуются окончаниями, разные части речи дают рифму свежее.
     * Сильнее нельзя: глубина тогда выталкивает наверх редкие слова (звеня́ вместо дня́).
     */
    const rankOf = (f: number, sup: number, w: string, si: number, p: string) => {
      let r = f;
      if (sup >= 0.75)
        r += 1.5 * depthSimilarity(qPre, preSupport(w, si));
      if (qPos && p && qPos !== "x" && p !== "x")
        r += qPos !== p ? 0.5 : p === "v" || p === "a" ? -0.5 : 0;
      return r;
    };
    const add = (i: number, tail: number, vowelsOk: boolean) => {
      const needSup = open || tail >= RHYME_MIN;
      const tab = ends[i];
      const nl = text.indexOf("\n", tab);
      const rec = text.slice(tab + 1, nl < 0 ? text.length : nl);
      for (const item of rec.split("|")) {
        const [w, s36, f, p] = item.split(",");
        // однобуквенные «а», «о», «и» — не рифмы, а мусор словаря; китай-город и
        // нелюбовь — само слово с приставкой, а не рифма к нему
        if (w === word || w.length < 2 || looksSameRoot(w, word) || word.length >= 4 && w.length > word.length && w.endsWith(word))
          continue;
        if (qVerb && p === "v" && prefixVerbPair(w, word))
          continue;
        const si = parseInt(s36, 36);
        const sup = needSup ? supportSimilarity(support, supportOf(w, si)) : 0;
        const score = wordScore(tail, open, sup);
        const tier = tierOf(score, tail, sup, vowelsOk);
        if (tier === "none")
          continue;
        const rhyme = tier === "exact" || tier === "near";
        // в созвучиях короткие и служебные слова только шумят
        if (!rhyme && (w.length < 3 || p === "x"))
          continue;
        const rank = rhyme ? rankOf(+f, sup, w, si, p) : +f;
        const e = { word: w, s: si, f: +f, p, syl: countSyllables(w), exact: tier === "exact", score, rank };
        (rhyme ? res.rhymes : tier === "conson" ? res.conson : res.asson).push(e);
      }
    };
    // у созвучий и ассонансов оценка слова равна оценке ключа (кроме открытого хвоста),
    // поэтому их ключи разбираются ступенями сверху вниз — до тех пор, пока раздел не
    // наберёт показываемое. Разбирать все слова класса значило бы сотни тысяч записей
    const later: { i: number; tail: number; vowelsOk: boolean }[] = [];
    for (const i of keys) {
      const c = codes[i];
      const tail = tailSimilarity(q, c);
      const vowelsOk = vowelsCompatible(q, c);
      if (tail < CONSON_MIN && !vowelsOk)
        continue;
      if (open || tail >= RHYME_MIN)
        add(i, tail, vowelsOk);
      else
        later.push({ i, tail, vowelsOk });
    }
    // звучание — ступенями по 0.05, внутри ступени частое слово важнее чуть лучшего созвучия
    const toBand = (x: number) => Math.round(x * 20);
    later.sort((a, b) => b.tail - a.tail);
    for (let k = 0; k < later.length; ) {
      const b = toBand(later[k].tail);
      // полнота считается на входе в ступень: внутри неё порядок решает частота, и
      // оборвать ступень посередине значило бы потерять частые слова её хвоста
      const fullC = res.conson.length >= CAP, fullA = res.asson.length >= CAP;
      for (; k < later.length && toBand(later[k].tail) === b; k++) {
        const { i, tail, vowelsOk } = later[k];
        if (!(tail >= CONSON_MIN ? fullC : fullA))
          add(i, tail, vowelsOk);
      }
      if (res.conson.length >= CAP && res.asson.length >= CAP)
        break;
    }
    const cmp = (a: RhymeEntry, b: RhymeEntry) => toBand(b.score) - toBand(a.score) || b.rank - a.rank || b.f - a.f || Math.abs(a.syl - qSyl) - Math.abs(b.syl - qSyl) || (a.word < b.word ? -1 : 1);
    res.rhymes.sort((a, b) => (b.exact ? 1 : 0) - (a.exact ? 1 : 0) || cmp(a, b));
    res.conson.sort(cmp);
    res.asson.sort(cmp);
    /*
     * Одна форма слова на всю выдачу: нало́гов и ито́гам не нужны, когда выше уже стоят
     * нало́га и ито́га, а тре́вогу в созвучиях — когда трево́га среди рифм. Разделы идут
     * сверху вниз, первой остаётся лучшая форма. Формы самого запроса отсеиваются по
     * любой из лемм: у доро́гой первая лемма — прилагательное, а вторая — сама доро́га.
     */
    const qLemmas = new Set<string>([word, ...this.lemmasOf(word)]);
    const seen = new Set<string>(qLemmas);
    const uniq = (list: RhymeEntry[], cap: number) => {
      const out: RhymeEntry[] = [];
      for (const e of list) {
        if (out.length >= cap)
          break;
        const lms = this.lemmasOf(e.word);
        const lm = lms[0] ?? e.word;
        if (seen.has(lm) || lms.some((l) => qLemmas.has(l)))
          continue;
        seen.add(lm);
        out.push(e);
      }
      return out;
    };
    res.rhymes = uniq(res.rhymes, Infinity);
    res.conson = uniq(res.conson, CAP);
    res.asson = uniq(res.asson, CAP);
    res.compound = this.compoundsFor(word, q, support, (f, sup, w, si, p) => rankOf(f, sup, w, si, p), cmp);
    this.soundCache = { key: cacheKey, res };
    return res;
  }
  /**
   * Составные рифмы: ударное слово и безударное за ним (мне́ бы к не́бо, губ бы к зу́бы).
   * Безударное добавляет слог, поэтому хозяева берутся из класса на слог короче. Ключ
   * хозяина склеивается с безударным (joinCodes) и грубо сверяется с запросом; прошедшие
   * фразы переоцениваются по собственной транскрипции — там видны и озвончение на стыке,
   * и слившиеся согласные. От ключа берутся три самых частых хозяина: ключи в файле
   * уже отсортированы по частоте, а длинный хвост редких слов с частицей — шум. От
   * каждого хозяина остаётся одна фраза, лучшая: «ге́рц бы, ге́рц вы, ге́рц же…» — не выбор.
   */
  compoundsFor(word: string, q: Uint8Array, support: string, rankOf: (f: number, sup: number, w: string, si: number, p: string) => number, cmp: (a: RhymeEntry, b: RhymeEntry) => number): RhymeEntry[] {
    const cls = keyClass(q);
    const nPost = +cls.slice(1);
    if (!this.rhymes || !(nPost >= 1))
      return [];
    const hostKeys = this.rhymeClass.get(cls[0] + (nPost - 1)) ?? [];
    const { text } = this.rhymes;
    const codes = this.rhymeCodes, ends = this.rhymeKeyEnd;
    const buf = new Uint8Array(128);
    const best = new Map<string, RhymeEntry>();
    for (const cl of CLITICS) {
      for (const i of hostKeys) {
        const hc = codes[i];
        if (hc.length + cl.codes.length > 60)
          continue;
        // запас 0.05: склейка грубая, точная оценка — у фразы целиком
        if (tailSimilarity(q, joinCodes(hc, cl.codes, buf)) < RHYME_MIN - 0.05)
          continue;
        const tab = ends[i];
        const nl = text.indexOf("\n", tab);
        let taken = 0;
        for (const item of text.slice(tab + 1, nl < 0 ? text.length : nl).split("|")) {
          if (taken >= 3)
            break;
          const [w, s36, f, p] = item.split(",");
          if (+f < 2 || w === word || w === cl.text || w.includes("-") || UNSTRESSED.has(w) || looksSameRoot(w, word))
            continue;
          if (cl.hosts && (!cl.hosts.includes(p) || PERSONAL.has(w) && PERSONAL.has(cl.text)))
            continue;
          const phrase = w + cl.sep + cl.text;
          // где-то, кто-то — уже слова словаря и стоят среди обычных рифм
          if (this.lookup(phrase))
            continue;
          const si = parseInt(s36, 36);
          const k = rhymeKey(phrase, si);
          const tail = tailSimilarity(q, encodeKey(k.key));
          const sup = supportSimilarity(support, k.support);
          const score = wordScore(tail, false, sup);
          if (score < RHYME_MIN)
            continue;
          taken++;
          const had = best.get(w);
          if (had && had.score >= score)
            continue;
          best.set(w, {
            word: phrase, s: si, f: +f, p, syl: countSyllables(phrase),
            exact: tierOf(score, tail, sup, true) === "exact", score, rank: rankOf(+f, sup, w, si, p)
          });
        }
      }
    }
    // одна фраза на лемму хозяина — у существительных, прилагательных и глаголов, где
    // формы одного слова (ду́п бы, ду́пы бы) друг друга только повторяют. Местоимения не
    // трогаем: у «мне» и «её» в словаре общая лемма «я», а для рифмы это разные слова
    const lemmaSeen = new Set<string>();
    const out = [...best.values()].filter((e) => {
      if (e.p !== "n" && e.p !== "a" && e.p !== "v")
        return true;
      const host = e.word.split(/[ -]/)[0];
      const lm = this.lemmasOf(host)[0] ?? host;
      if (lemmaSeen.has(lm))
        return false;
      lemmaSeen.add(lm);
      return true;
    });
    out.sort((a, b) => (b.exact ? 1 : 0) - (a.exact ? 1 : 0) || cmp(a, b));
    return out.slice(0, 300);
  }
  /** Созвучия (согласные близки) и ассонансы (совпали только гласные) — см. soundsFor. */
  assonancesFor(word: string, s: number) {
    const { conson, asson } = this.soundsFor(word, s);
    return { conson, asson };
  }
  groupsAt(idx: TextIndex | null, word: string): string[][] | null {
    if (!idx)
      return null;
    const line = findLine(idx, word + "	");
    if (!line)
      return null;
    return line.slice(word.length + 1).split("|").map((g) => g.split(","));
  }
  /** Свои группы слова, иначе — группы его лемм (с пометкой, чьи они). */
  resolveGroups(get: (w: string) => string[][] | null, word: string, maxGroups: number): Synonyms | null {
    const own = get(word);
    if (own)
      return { lemma: null, groups: own.slice(0, maxGroups) };
    const names: string[] = [];
    const groups = [];
    for (const lm of this.lemmasOf(word).slice(0, 2)) {
      const g = get(lm);
      if (g && !names.includes(lm)) {
        names.push(lm);
        groups.push(...g);
      }
    }
    if (groups.length === 0)
      return null;
    return { lemma: names.join(", "), groups: groups.slice(0, maxGroups) };
  }
  async pronunciationFor(word: string): Promise<Pronunciation[]> {
    const line = await this.shardLine("pronunciation", this.pronunciation, word + "\t");
    if (!line) return [];
    try {
      const rows: Pronunciation[] = JSON.parse(line.slice(word.length + 1));
      return rows.filter(r => Array.isArray(r) && typeof r[1] === "string");
    } catch { return []; }
  }
  async readingFor(word: string): Promise<Reading> {
    const empty: Reading = { articles: [], lemma: null };
    if (!this.senses && !this.hasBlocks("senses")) return empty;
    const synonym = this.synonymsFor(word);
    const lemma = synonym?.lemma;
    const keys = lemma && !lemma.includes(",") ? [word, lemma] : [word];
    for (const key of keys) {
      const line = await this.shardLine("senses", this.senses, key + "\t");
      if (!line) continue;
      try {
        const articles: Article[] = JSON.parse(line.slice(key.length + 1));
        if (Array.isArray(articles) && articles.every(a => Array.isArray(a?.senses)))
          return { articles, lemma: key === word ? null : key };
      } catch { /* Старая плоская выдача остаётся доступна. */ }
    }
    return empty;
  }
  /** Синонимы: Викисловарь + Абрамов/АОТ. */
  synonymsFor(word: string) {
    return this.resolveGroups((w) => this.groupsAt(this.syns, w), word, 10);
  }
  /**
   * Личные словари синонимов — каждый отдельным блоком во вкладке «Синонимы»,
   * в том же порядке, что задан перетаскиванием в настройках.
   */
  localSynDicts(word: string): LocalSynDict[] {
    const out = [];
    for (const id of this.localOrder) {
      const e = this.local.get(id);
      if (!e || !e.enabled || e.kind !== "syns")
        continue;
      const res = this.resolveGroups((w) => this.groupsAt(e.idx, w), word, 6);
      if (res)
        out.push({ id, name: e.name, lemma: res.lemma, groups: res.groups });
    }
    return out;
  }
  /** Антонимы (Викисловарь). */
  antonymsFor(word: string) {
    return this.resolveGroups((w) => this.groupsAt(this.ants, w), word, 3);
  }
  /** Ассоциации (КартаСлов). */
  associationsFor(word: string) {
    return this.resolveGroups((w) => this.groupsAt(this.assoc, w), word, 3);
  }
  /** Гиперонимы — общее понятие (Викисловарь): дорога → пространство, линия. */
  hypernymsFor(word: string) {
    return this.resolveGroups((w) => this.groupsAt(this.hyper, w), word, 1);
  }
  /** Гипонимы — частные виды (Викисловарь): дорога → улица, тропа, шоссе. */
  hyponymsFor(word: string) {
    return this.resolveGroups((w) => this.groupsAt(this.hypo, w), word, 1);
  }
  /** Родственные слова — однокоренные (Викисловарь): быстрый → быстро, быстрота. */
  relatedFor(word: string) {
    return this.resolveGroups((w) => this.groupsAt(this.related, w), word, 1);
  }
  /** Омофоны относятся к конкретному произношению, без перехода к лемме. */
  homophonesFor(word: string, stress: number | null): Synonyms | null {
    const declared = new Set<string>(), inferred = new Set<string>();
    for (const row of this.valueAt(this.homophones, word).split("|")) {
      const [s, other] = row.split(":");
      if (!other || (stress !== null && +s !== stress)) continue;
      if (other.startsWith("?")) inferred.add(other.slice(1));
      else declared.add(other);
    }
    for (const w of declared) inferred.delete(w);
    const groups = [[...declared], [...inferred]];
    return declared.size || inferred.size ? {lemma: null, groups} : null;
  }
  relationsFor(word: string, stress: number | null) {
    type Kind = "meronyms" | "holonyms" | "coordinate_terms";
    type Row = { key: Kind; items: string[]; s: number; gloss: string };
    const out = new Map<Kind, Synonyms>();
    if (!this.relations) return out;
    for (const key of [word, ...this.lemmasOf(word).slice(0, 2)]) {
      const text = this.valueAt(this.relations, key);
      if (!text) continue;
      let rows: Row[];
      try { rows = JSON.parse(text); } catch { continue; }
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (key === word && stress !== null && row.s >= 0 && row.s !== stress) continue;
        if (!out.has(row.key)) out.set(row.key, {lemma: key === word ? null : key, groups: [], labels: []});
        const part = out.get(row.key);
        part.groups.push(row.items);
        part.labels.push(row.gloss);
      }
      break;
    }
    return out;
  }
  metagramsFor(word: string) {
    return this.resolveGroups((w) => this.groupsAt(this.metagrams, w), word, 1);
  }
  /** Анаграммы (Викисловарь): дом → мод. */
  anagramsFor(word: string) {
    return this.resolveGroups((w) => this.groupsAt(this.anagrams, w), word, 1);
  }
  phraseItems(word: string): PhraseItem[] | null {
    if (!this.phrasesIdx)
      return null;
    const line = findLine(this.phrasesIdx, word + "	");
    if (!line)
      return null;
    return line.slice(word.length + 1).split("|").map((it) => {
      const tilde = it.indexOf("~");
      return { phrase: tilde > 0 ? it.slice(0, tilde) : it, gloss: tilde > 0 ? it.slice(tilde + 1) : "" };
    });
  }
  /** Фразы и идиомы со словом (Викисловарь); свои, иначе — по леммам. */
  phrasesFor(word: string): Phrases | null {
    const own = this.phraseItems(word);
    if (own)
      return { lemma: null, items: own };
    const names: string[] = [];
    const items = [];
    const seen = /* @__PURE__ */ new Set();
    for (const lm of this.lemmasOf(word).slice(0, 2)) {
      const got = this.phraseItems(lm);
      if (got && !names.includes(lm)) {
        names.push(lm);
        for (const it of got) {
          if (!seen.has(it.phrase)) {
            seen.add(it.phrase);
            items.push(it);
          }
        }
      }
    }
    if (items.length === 0)
      return null;
    return { lemma: names.join(", "), items };
  }
  /** Разобрать одну строку переводного индекса. */
  translationGroupsAt(idx: TextIndex | null, word: string): TranslationGroup[] {
    if (!idx)
      return [];
    const line = findLine(idx, word + "\t");
    if (!line)
      return [];
    return line.slice(word.length + 1).split("\x1e").map((record) => {
      const fields = record.split("\x1f");
      return { pos: fields[0], words: fields.slice(1).filter(Boolean) };
    }).filter((group) => group.words.length > 0);
  }
  /** Английское заголовочное слово → русские переводы, сгруппированные по части речи. */
  translationsFor(word: string): Translations | null {
    const groups = this.translationGroupsAt(this.translations, word);
    return groups.length > 0 ? { groups } : null;
  }
  /** Русское слово (или его лемма) → английские переводы из того же FreeDict. */
  englishTranslationsFor(word: string): Translations | null {
    const key = word.toLowerCase().replace(/\u0301/g, "");
    const own = this.translationGroupsAt(this.translationsRuEn, key);
    if (own.length > 0)
      return { groups: own };
    const merged = new Map<string, Set<string>>();
    for (const lemma of this.lemmasOf(key).slice(0, 2)) {
      for (const group of this.translationGroupsAt(this.translationsRuEn, lemma)) {
        let words = merged.get(group.pos);
        if (!words) {
          words = new Set();
          merged.set(group.pos, words);
        }
        for (const value of group.words)
          words.add(value);
      }
    }
    const groups = [...merged].map(([pos, words]) => ({ pos, words: [...words] }));
    return groups.length > 0 ? { groups } : null;
  }
  stringListAt(idx: TextIndex | null, word: string, sep: string): string[] | null {
    if (!idx)
      return null;
    const line = findLine(idx, word + "	");
    return line ? line.slice(word.length + 1).split(sep) : null;
  }
  /** Свой список строк, иначе — списки лемм (идиомы/пословицы; sep — разделитель файла). */
  resolveStringList(idx: TextIndex | null, word: string, sep: string): StringList | null {
    const own = this.stringListAt(idx, word, sep);
    if (own)
      return { lemma: null, items: own };
    const names: string[] = [];
    const items = [];
    const seen = /* @__PURE__ */ new Set();
    for (const lm of this.lemmasOf(word).slice(0, 2)) {
      const got = this.stringListAt(idx, lm, sep);
      if (got && !names.includes(lm)) {
        names.push(lm);
        for (const it of got)
          if (!seen.has(it)) {
            seen.add(it);
            items.push(it);
          }
      }
    }
    if (items.length === 0)
      return null;
    return { lemma: names.join(", "), items };
  }
  /** Устойчивые сочетания и идиомы (Викисловарь): вот где собака зарыта. */
  idiomsFor(word: string) {
    return this.resolveStringList(this.idioms, word, "|");
  }
  /** Пословицы и поговорки (Викисловарь): хлеб — всему голова. */
  proverbsFor(word: string) {
    return this.resolveStringList(this.proverbs, word, "|");
  }
  /** Парадигма словоформ с ударениями (Викисловарь); свои, иначе — у леммы формы. */
  async formsFor(word: string): Promise<Forms | null> {
    const parse = async (w: string) => {
      const line = await this.shardLine("forms", this.formsIdx, w + "	");
      if (!line)
        return null;
      return line.slice(w.length + 1).split("|").map((e) => {
        const c = e.indexOf(":");
        return { label: c >= 0 ? e.slice(0, c) : "", form: c >= 0 ? e.slice(c + 1) : e };
      });
    };
    const own = await parse(word);
    if (own)
      return { lemma: null, rows: own };
    for (const lm of this.lemmasOf(word).slice(0, 1)) {
      const rows = await parse(lm);
      if (rows)
        return { lemma: lm, rows };
    }
    return null;
  }
  // В старой базе у глаголов часто нет ё даже в ударных личных окончаниях.
  // Учитываем часть речи и место ударения, не затрагиваем «чел», «хотел», «съешь».
  spokenYo(word: string, stress: number, pos: string) {
    if (word[stress] !== "е") return word;
    const mapped = this.yoMap.get(word);
    if (mapped?.[stress] === "ё") return mapped;
    // Несколько частых форм без собственной записи в карте лемм.
    if ((pos === "n" && /^(?:пчел|актер(?:а|у|ом|е|ы|ов|ам|ами|ах)?)$/.test(word)) ||
        (pos === "a" && word === "тяжел")) return word.slice(0, stress) + "ё" + word.slice(stress + 1);
    if (pos !== "v") return word;
    const tail = word.slice(stress);
    if (/^е(?:шь(?:ся)?|т(?:ся)?|м(?:ся)?|те(?:сь)?)$/.test(tail)) {
      if (/^е(?:м|шь)/.test(tail) && (stress === 0 || this.lemmasOf(word).some(l => l.endsWith("есть"))))
        return word;
    } else if (stress !== word.length - 2 || !/(?:шел|чел|жег|нес|вел)$/.test(word)) {
      return word;
    }
    return word.slice(0, stress) + "ё" + word.slice(stress + 1);
  }
  // Переносим только затронутые записи. Индекс рифм группируется по звучанию,
  // порядок строк ему не важен. Сами .gz на диске остаются прежними.
  private repairYoKeys(raw: string) {
    const moved = new Map<string, string[]>();
    const base = raw.replace(/^э[^\t\n]*\t[^\n]*/gm, line => {
      const start = line.indexOf("\t") + 1;
      const keep = line.slice(start).split("|").filter(item => {
        const [word, s, , pos] = item.split(",");
        const stress = parseInt(s, 36);
        const spoken = this.spokenYo(word, stress, pos);
        if (spoken === word) return true;
        const { key } = rhymeKey(spoken, stress);
        if (!moved.has(key)) moved.set(key, []);
        moved.get(key).push(spoken + item.slice(word.length));
        return false;
      });
      return keep.length ? line.slice(0, start) + keep.join("|") : "";
    });
    if (!moved.size) return raw;
    const rows = Array.from(moved, ([key, entries]) => key + "\t" + entries.join("|"));
    return base.replace(/\n{2,}/g, "\n").trim() + "\n" + rows.join("\n");
  }
  normalizeYo(word: string) {
    const mapped = this.yoMap.get(word);
    if (mapped) return mapped;
    if (!word.includes("е") || word.includes("ё")) return word;
    const variants = this.lookup(word);
    if (variants?.length !== 1) return word;
    const { s, p } = variants[0];
    return this.spokenYo(word, s, p);
  }
  /**
   * Аллитерации: слова с тем же начальным согласным кластером (стр → страна, строка,
   * струна…) — для созвучных зачинов строк. Слова отсортированы, поэтому нижнюю границу
   * префикса ищем бинарно, дальше линейный скан по блоку.
   */
  alliterationsFor(word: string): RhymeEntry[] {
    let _a;
    if (!this.words)
      return [];
    const prefix = alliterationPrefix(word);
    if (prefix.length < 2)
      return [];
    const { text, offsets } = this.words;
    let lo = 0, hi = offsets.length - 1, start = offsets.length;
    while (lo <= hi) {
      const mid = lo + hi >> 1;
      const s = offsets[mid];
      const probe = text.slice(s, Math.min(s + prefix.length, text.length));
      if (probe < prefix)
        lo = mid + 1;
      else {
        start = mid;
        hi = mid - 1;
      }
    }
    const qSyl = countSyllables(word);
    const out = [];
    for (let i = start; i < offsets.length; i++) {
      const s = offsets[i];
      if (!text.startsWith(prefix, s))
        break;
      const tab = text.indexOf("	", s);
      const w = text.slice(s, tab);
      if (w === word || looksSameRoot(w, word))
        continue;
      const nl = text.indexOf("\n", tab);
      const [s36, f, p] = text.slice(tab + 1, nl < 0 ? text.length : nl).split(";")[0].split(",");
      if (p === "x")
        continue;
      out.push({ word: w, s: parseInt(s36, 36), f: +f, p, syl: countSyllables(w), exact: false });
    }
    /*
     * Дедуп по лемме: группировка идёт по НАЧАЛУ слова, поэтому в блок попадают все формы
     * одного гнезда (странный/странное/странным) — рифмы этим не страдают, там формы уходят
     * в разные ключи по концу. Сортируем ДО обращения к леммам: у кластера вроде «пр» в блоке
     * до тридцати тысяч слов, а показываем две тысячи — незачем искать лемму каждому. Идём
     * по убыванию частоты и останавливаемся, набрав нужное; в лемматизации это разница
     * между 30 тысячами двоичных поисков и парой тысяч (68 мс против 5 на «правде»).
     */
    out.sort((a, b) => b.f - a.f || Math.abs(a.syl - qSyl) - Math.abs(b.syl - qSyl) || (a.word < b.word ? -1 : 1));
    const seen = /* @__PURE__ */ new Map<string, number>();
    const list: RhymeEntry[] = [];
    for (const e of out) {
      if (list.length >= 2e3)
        break;
      const lemma = (_a = this.lemmasOf(e.word)[0]) != null ? _a : e.word;
      const at = seen.get(lemma);
      if (at === void 0) {
        seen.set(lemma, list.length);
        list.push(e);
        continue;
      }
      // сама лемма — лучший представитель гнезда, чем любая её форма; частота тут уже
      // не спорит: список отсортирован, и первым пришло самое частотное
      if (e.word === lemma && list[at].word !== lemma)
        list[at] = e;
    }
    return list;
  }
  /** Варианты ударения слова или null, если слова нет. */
  lookup(word: string): StressVariant[] | null {
    if (!this.words)
      return null;
    const line = findLine(this.words, word + "\t");
    if (!line && word.includes("ё")) {
      const plain = word.replace(/ё/g, "е");
      const matches = this.lookup(plain)?.filter(v => this.spokenYo(plain, v.s, v.p) === word);
      return matches?.length ? matches : null;
    }
    if (!line)
      return null;
    return line.slice(word.length + 1).split(";").map((v) => {
      const [s36, f, p] = v.split(",");
      return { s: parseInt(s36, 36), f: +f, p };
    });
  }
  /** Глагол ли слово хоть в одном варианте — для отсева приставочных пар. */
  isVerb(word: string) {
    const v = this.lookup(word);
    return !!v && v.some((x) => x.p === "v");
  }
  /** Отранжированные рифмы к слову в конкретном варианте ударения: точные, за ними близкие. */
  rhymesFor(word: string, s: number) {
    return this.soundsFor(word, s).rhymes;
  }
};

export { RhymeDict };
