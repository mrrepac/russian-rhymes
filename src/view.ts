import { generateRhymes, lexCat } from "./generate";
import { alternatives, parseQuery, readPhrase, findPhrases, phraseScorer, scorePhrase, type Part, type PhraseHit, type PhraseIndex } from "./multi";
import { grammarFields, validGrammar, selectReading, type Reading } from "./wiki";
import { ItemView, Menu, Notice, Platform, setIcon } from "obsidian";
import type { Editor, WorkspaceLeaf } from "obsidian";
import { RHYME_MIN, VOWELS, countSyllables, encodeKey, looksSameRoot, markStress, rhymeKey, tailSimilarity } from "./phonetics";
import type { Pronunciation, Definitions, Forms, GenCat, LocalSynDict, Phrases, RhymeEntry, ShardInfo, StressVariant, StringList, Synonyms, Translations } from "./dict";
import type { RhymeDict } from "./dict";
import type { RhymesSettings } from "./main";
import { t } from "./i18n";

type TabId = "multi" | "rhymes" | "meaning" | "assoc" | "gen";
type SoundKind = "all" | "exact" | "near" | "compound" | "conson" | "asson" | "allit";
/** Готовые подписи для чипов одной отрисовки — см. chipLabels(). */
interface ChipLabels {
  pos: Record<string, string>;
  lex: string[];
  mood: Record<string, string>;
  sem: Record<string, string>;
  hint: string;
  related: string;
}
/*
 * Плагин описан структурно, а не импортом типа из main.ts: там класс объявлен
 * выражением (const X = class …), а такое имя типа не создаёт — и форму менять нельзя,
 * по ней тестовый стенд вынимает класс из бандла. Заодно видно, что панели от плагина нужно.
 */
interface HostPlugin {
  settings: RhymesSettings;
  // пасхалка «фристайл»: раздел генератора открыт в этом запуске. Не настройка —
  // в data.json ей делать нечего, слово вводят заново после каждого запуска
  genUnlocked: boolean;
  // тип берётся из значения: RhymeDict объявлен выражением, имени типа у него нет.
  // Импорт только типовой — esbuild его стирает, кольца в сборке не возникает
  dict: InstanceType<typeof RhymeDict>;
  getEditor(): Editor | null;
  saveSettings(): Promise<void>;
  refreshPanel(): void;
  getUserStress(word: string): number | undefined;
  setUserStress(word: string, s: number | null): void;
  warnBadDicts(): void;
  warnMissingShards(): void;
  downloadDict(onProgress?: (done: number, total: number) => void): Promise<{ ok: boolean; failed: string[] }>;
}

const VIEW_TYPE_RHYMES = "russian-rhymes-view";
const stripStress = (s: string) => s.replace(/́/g, "");
const isEnglishWord = (word: string) => /^[a-z]+(?:['-][a-z]+)*$/.test(word);
const POS_LABEL = (): Record<string, string> => ({
  n: t("posN"),
  v: t("posV"),
  a: t("posA"),
  d: t("posD"),
  i: t("posI"),
  x: ""
});
const lexLabels = () => [t("lexBase"), t("lexDaily"), t("lexFreq"), t("lexCommon"), t("lexLess"), t("lexRare")];
/**
 * Клаузула: сколько слогов в окончании, считая от ударного. s — индекс ударной гласной
 * в слове, поэтому это просто число гласных в хвосте. 1 — мужская (дом, окно), 2 —
 * женская (до́ма, сту́жа), 3 — дактилическая (де́вочка), больше — гипердактилическая.
 */
const clausulaOf = (word: string, s: number) => countSyllables(word.slice(s));
const clausula = (e: RhymeEntry) => clausulaOf(e.word, e.s);
/** Закрытый ударный слог: у «кра́сный» это «крас», чтобы слева нашлись «алмаз» и «рас». */
function stressedClosedSyllable(word: string, s: number) {
  if (s < 0)
    return null;
  let start = s;
  while (start > 0 && !VOWELS.includes(word[start - 1]))
    start--;
  let next = s + 1;
  while (next < word.length && !VOWELS.includes(word[next]))
    next++;
  if (next >= word.length)
    return null;
  const coda = word.slice(s + 1, next);
  if (coda.length < 2)
    return null;
  const kept = coda.slice(0, -1);
  if (!kept)
    return null;
  return { text: word.slice(start, s + 1) + kept, stress: s - start };
}
const SONORANTS = "лмнрй";
/** Границы ударного слога: у «хитрый» это «хит», у «чел» — «чел». */
function stressedSyllable(word: string, s: number) {
  if (s < 0)
    return null;
  let start = s;
  while (start > 0 && !VOWELS.includes(word[start - 1]))
    start--;
  let next = s + 1;
  while (next < word.length && !VOWELS.includes(word[next]))
    next++;
  return { start, next, coda: word.slice(s + 1, next), text: word.slice(start, next) };
}
/** Открытый ударный слог: у «хитрый» кластер «тр» уходит в следующий слог, остаётся «хи» для «грехи». */
function stressedOpenSyllable(word: string, s: number) {
  const syl = stressedSyllable(word, s);
  if (!syl || syl.next >= word.length || syl.coda.length < 2 || !/[рл]$/.test(syl.coda))
    return null;
  return { text: word.slice(syl.start, s + 1), stress: s - syl.start };
}
/** Соседние слоги с другим сонорным: «чел» даёт «чем», чтобы справа нашлось «ничем». */
function stressedSonorantSwaps(word: string, s: number) {
  const syl = stressedSyllable(word, s);
  if (!syl || syl.next < word.length || syl.coda.length !== 1 || !SONORANTS.includes(syl.coda))
    return [];
  const out: { text: string; stress: number }[] = [];
  for (const c of SONORANTS) {
    if (c === syl.coda)
      continue;
    out.push({ text: word.slice(0, s + 1) + c, stress: s });
  }
  return out;
}
/** В каждой группе слогов близкие рифмы встают после первых точных, иначе «грехи» тонет среди «бронхит». */
function liftNearRhymes(rhymes: RhymeEntry[], near: Set<string>, head = 16) {
  if (!near.size)
    return rhymes;
  const groups = new Map<number, { base: RhymeEntry[]; lift: RhymeEntry[] }>();
  for (const e of rhymes) {
    let group = groups.get(e.syl);
    if (!group) {
      group = { base: [], lift: [] };
      groups.set(e.syl, group);
    }
    (near.has(e.word) ? group.lift : group.base).push(e);
  }
  const out: RhymeEntry[] = [];
  for (const group of groups.values())
    out.push(...group.base.slice(0, head), ...group.lift, ...group.base.slice(head));
  return out;
}
/**
 * Название шарда. Перечислено вручную, а не собрано из ключа: t() принимает только
 * существующие ключи, и склеенный ключ такой проверки не проходит. Таблица строится
 * на каждый вызов — язык берётся из moment в момент обращения.
 */
function shardTitle(name: string) {
  const titles: Record<string, string> = {
    words: t("shardWords"),
    rhymes: t("shardRhymes"),
    forms: t("shardForms"),
    definitions: t("shardDefinitions"),
    synonyms: t("shardSynonyms"),
    antonyms: t("shardAntonyms"),
    associations: t("shardAssociations"),
    hypernyms: t("shardHypernyms"),
    hyponyms: t("shardHyponyms"),
    related: t("shardRelated"),
    idioms: t("shardIdioms"),
    proverbs: t("shardProverbs"),
    homophones: t("secHomophones"),
    metagrams: t("shardMetagrams"),
    anagrams: t("shardAnagrams"),
    lemmas: t("shardLemmas"),
    phrases: t("shardPhrases"),
    translations: t("shardTranslations"),
    translationsRuEn: t("shardTranslationsRuEn"),
    sentiment: t("shardSentiment"),
    semantics: t("shardSemantics"),
    yo: t("shardYo"),
    relations: t("shardRelations"),
    pronunciation: t("pronunciation"),
    senses: t("shardSenses"),
    grammar: t("shardGrammar"),
    styles: t("shardStyles"),
    generator: t("shardGenerator")
  };
  return titles[name] || name;
}
/** Размер файла человеку: мегабайты с десятой, мелочь — в килобайтах. */
function fmtSize(bytes: number) {
  if (bytes >= 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(1)} ${t("unitMb")}`;
  return `${Math.max(1, Math.round(bytes / 1024))} ${t("unitKb")}`;
}
/**
 * Список файлов словаря — один на настройки и на панель. Живёт тут, а не в main.ts,
 * потому что панель идёт в сборке раньше: обратный импорт замкнул бы кольцо.
 * withTotal — строка итога; в панели её роль играет заголовок свёрнутого блока.
 */
function renderShardList(host: HTMLElement, inv: ShardInfo[], withTotal: boolean) {
  let have = 0, bytes = 0;
  for (const s of inv) {
    const row = host.createDiv({ cls: "rr-shardrow" });
    row.createSpan({ cls: "rr-shard-name", text: shardTitle(s.name) });
    if (s.present && !s.broken) {
      have++;
      bytes += s.size;
      row.createSpan({ cls: "rr-shard-size", text: fmtSize(s.size) });
    } else {
      row.addClass("rr-shard-bad");
      // «повреждён» и «нет файла» — разные беды: первый чинится перекачиванием этого
      // файла, второй мог и не скачаться вовсе
      row.createSpan({ cls: "rr-shard-size", text: s.broken ? t("invBroken") : t("invMissing") });
    }
  }
  if (withTotal)
    host.createDiv({ cls: "rr-shard-note", text: `${t("invTotal")} ${have}/${inv.length} \xB7 ${fmtSize(bytes)}` });
  if (have < inv.length)
    host.createDiv({ cls: "rr-shard-note rr-shard-bad", text: t("invHint") });
}
const CLAUS_LABEL = (): Record<number, string> => ({
  1: t("clausM"),
  2: t("clausF"),
  3: t("clausD"),
  4: t("clausH")
});
// тональность слова (КартаСлов): порядок задаёт и порядок пунктов меню
const MOOD_KEYS = ["p", "n", "u"];
const MOOD_LABEL = (): Record<string, string> => ({
  p: t("moodLight"),
  n: t("moodDark"),
  u: t("moodPlain")
});
// смысловые категории (КартаСлов, облегчённая разметка): x и d — абстрактное, остальное конкретное.
// Порядок — от крупных к мелким, меню строится по нему
const SEM_KEYS = ["h", "t", "p", "a", "r", "f", "s", "v", "b", "c", "x", "d"];
const SEM_ABSTRACT = ["x", "d"];
const SEM_LABEL = (): Record<string, string> => ({
  h: t("semHuman"),
  t: t("semThing"),
  p: t("semPlace"),
  a: t("semAnimal"),
  r: t("semPlant"),
  f: t("semFood"),
  s: t("semSubstance"),
  v: t("semTransport"),
  b: t("semAnatomy"),
  c: t("semConstruction"),
  x: t("semAbstract"),
  d: t("semAction")
});
// две сборные группы поверх категорий: ради них слой и брали
const SEM_CONCRETE_ALL = "+";
const SEM_ABSTRACT_ALL = "-";
const PAGE = 50;
const PAGE_MORE = 200;
// допустимые значения запоминаемых фильтров — data.json правят и руками
const POS_KEYS = ["n", "v", "a", "d", "i", "x"];
function normalizePos(value: string) {
  if (!value || typeof value !== "string" || [...value].some(k => !POS_KEYS.includes(k))) return "";
  const keys = POS_KEYS.filter(k => value.includes(k));
  return keys.length === POS_KEYS.length ? "" : keys.join("");
}
const KIND_KEYS = ["all", "exact", "near", "compound", "conson", "asson", "allit"];
const MOOD_FILTER_KEYS = ["", ...MOOD_KEYS];
const SEM_FILTER_KEYS = ["", SEM_CONCRETE_ALL, SEM_ABSTRACT_ALL, ...SEM_KEYS];
// что грузить при старте: ничего / первую волну / обе. Толкования и формы — 360 МБ
// из ~500 МБ всего словаря, поэтому выбор заметно меняет цену запуска
const STARTUP_KEYS = ["none", "rhymes", "full"];
// копилка: сколько последних взятых слов помним. Больше в черновик одной песни и не нужно,
// а список, который не влезает на экран, перестаёт читаться
const STASH_MAX = 60;
// вставка слова в заметку: Alt+клик на десктопе, долгое нажатие на телефоне
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP = 10;
// одно и то же слово, скопированное дважды подряд (двойной клик = провал в слово), не
// должно давать два уведомления подряд
const COPY_NOTICE_MS = 600;
const insertHint = () => t(Platform.isMobile ? "insertHintTouch" : "insertHint");
// перетаскивание — мышиный жест: на телефоне о нём говорить незачем
const dragHint = () => Platform.isMobile ? "" : " \xB7 " + t("dragHint");
// правая кнопка есть только на десктопе; на телефоне долгое нажатие занято вставкой
const stashHint = () => Platform.isMobile ? "" : " \xB7 " + t("stashAddHint");
// подсказка к кнопке «качество»: чем один вид созвучия отличается от другого
const KIND_HINT = (): Partial<Record<SoundKind, string>> => ({
  all: t("kindAllHint"),
  exact: t("rhymesHint"),
  near: t("nearHint"),
  compound: t("compoundHint"),
  conson: t("consonHint"),
  asson: t("assonHint"),
  allit: t("allitHint")
});
const displayCmp = (a: RhymeEntry, b: RhymeEntry) => lexCat(a.f) - lexCat(b.f) || a.word.localeCompare(b.word, "ru");
/** Подпись выбранного значения фильтра; выбор вне списка показываем как «все». */
function optLabel<V>(opts: [V, string][], value: V) {
  const hit = opts.find(([v]) => v === value);
  return hit ? hit[1] : t("filterAll");
}
const RhymesView = class extends ItemView {
  plugin: HostPlugin;
  word: string;
  query = ""; // полное выделение; словарные разделы по-прежнему работают с последним словом
  parts: Part[] = [];
  multiPick: [string, string] = ["", ""];
  multiPickStress: [number, number] = [-1, -1];
  multiColShown: [number, number] = [PAGE, PAGE];
  multiSameSyl = true;
  multiDictBox: HTMLElement | null = null;
  private generatedBox: HTMLElement | null = null;
  private generationSeq = 0;
  generation: Promise<void> = Promise.resolve();
  multiPhraseHits: PhraseHit[] | null = null;
  multiIndex: PhraseIndex | null = null;
  multiPhraseEmpty = "";
  multiPaintCols: (() => void) | null = null;
  variants: StressVariant[];
  stress: number | null; // индекс ударной гласной (словарный или ручной)
  all: RhymeEntry[];
  compAll: RhymeEntry[]; // составные: слово + безударное (мне́ бы)
  consAll: RhymeEntry[];
  assonAll: RhymeEntry[];
  allitAll: RhymeEntry[];
  tab: TabId;
  soundKindPref: SoundKind; // что выбрал пользователь — держится при смене слова
  soundKind: SoundKind; // и он же эффективный: падает в «все» там, где вида нет
  synonyms: Synonyms | null;
  localSyns: LocalSynDict[];
  antonyms: Synonyms | null;
  hypernyms: Synonyms | null;
  hyponyms: Synonyms | null;
  related: Synonyms | null;
  associations: Synonyms | null;
  homophones: Synonyms | null = null;
  metagrams: Synonyms | null;
  anagrams: Synonyms | null;
  relations = new Map<string, Synonyms>();
  pronunciation: Pronunciation[] = [];
  playing: HTMLAudioElement | null = null;
  reading: Reading = {articles: [], lemma: null};
  allForms: Forms | null = null;
  allDefinitions: Definitions | null = null;
  definitions: Definitions | null;
  translations: Translations | null;
  englishTranslations: Translations | null;
  forms: Forms | null;
  phrases: Phrases | null;
  idioms: StringList | null;
  proverbs: StringList | null;
  relatedWords: Set<string>;
  sylFilter: number; // 0 = все, 4 = 4+
  clausFilter: number; // 0 = все, 1 мужская, 2 женская, 3 дактилическая, 4 гипердактилическая
  clausOn: number; // он же, но действующий: 0 там, где клаузула у всех одна (см. renderSoundResults)
  grammarFilter = 0;
  grammarMap = new Map<RhymeEntry, number[]>();
  styleFilter = 0;
  styleMap = new Map<RhymeEntry, number>();
  posFilter: string; // разрешённые коды без разделителя, '' = все
  moodFilter: string; // '' = все, иначе код из MOOD_KEYS
  moodOn: string; // он же действующий: '' там, где капсулы нет (см. renderSoundResults)
  semFilter: string; // '' = все, '+' конкретное, '-' абстрактное, иначе код из SEM_KEYS
  semOn: string; // он же действующий
  // пометы кандидатов текущего слова: считаются один раз в loadRhymes, а не на каждый фильтр
  moodMap: Map<string, string>;
  semMap: Map<string, string>;
  // копилка: что вы за сессию скопировали или вставили. Не настройка и не данные —
  // черновик, поэтому живёт на панели, а не в data.json
  stash: string[];
  stashOpen: boolean;
  stashHost: HTMLElement | null;
  semanticOnly: boolean;
  moreFiltersOpen = false;
  filterRedraw: (() => void) | null = null;
  shown: number;
  sectionOpen: Partial<Record<SoundKind, boolean>>;
  sectionShown: Partial<Record<SoundKind, number>>;
  semOpen: Record<string, boolean>;
  navStack: string[];
  navPos: number;
  navigating: boolean; // true во время перехода назад — чтобы не писать в историю
  genCats: Set<GenCat>;
  genTiers: Set<number>; // 0 базовая, 1 частотная
  genCount: number;
  genWords: string[];
  genHost: HTMLElement | null;
  genDefs: Map<string, string[]>;
  genBag: string[];
  genBagPos: number;
  genBagKey: string;
  resultsHost: HTMLElement | null;
  copyTimers: Set<number>;
  // номер текущего показа слова: showWord ждёт словарь и блочные шарды, а за время
  // ожидания слово могут сменить (двойной клик по чипу). Устаревший
  // показ обязан выйти молча, иначе панель склеивала бы данные двух разных слов
  loadSeq: number;
  // объединённый список текущего вида: за одну отрисовку он нужен четырежды (разброс
  // клаузул, счётчики двух помет, сама выдача), а в виде «все» это склейка до 11 тыс. слов
  soundEpoch: number;
  soundCacheKey: string;
  soundCacheList: RhymeEntry[] | null;
  // последнее скопированное слово и когда — чтобы не показывать два уведомления подряд
  lastCopied: string;
  lastCopiedAt: number;
  // элементы шапки: создаются в onOpen, до него их нет
  inputEl!: HTMLInputElement;
  clearBtn!: HTMLElement;
  bodyEl!: HTMLElement;

  // отложенные таймеры клика (копия) и долгого нажатия (вставка) — гасим при закрытии/перерисовке
  constructor(leaf: WorkspaceLeaf, plugin: HostPlugin) {
    super(leaf);
    this.word = "";
    this.variants = [];
    this.stress = null;
    // индекс ударной гласной (словарный или ручной)
    this.all = [];
    this.tab = "rhymes";
    // выбранный вид созвучия и он же «эффективный»: pref держится при смене слова,
    // soundKind падает в «все» на словах, где такого вида нет
    this.soundKindPref = "all";
    this.soundKind = "all";
    this.synonyms = null;
    // личные словари синонимов: [{id, name, lemma, groups}] — свои блоки во вкладке «Синонимы»
    this.localSyns = [];
    this.antonyms = null;
    this.hypernyms = null;
    this.hyponyms = null;
    this.related = null;
    this.associations = null;
    this.metagrams = null;
    this.anagrams = null;
    this.definitions = null;
    this.translations = null;
    this.englishTranslations = null;
    this.forms = null;
    this.phrases = null;
    this.idioms = null;
    this.proverbs = null;
    this.sylFilter = 0;
    // 0 = все, 4 = 4+
    // сколько слогов занимает окончание, считая от ударного: 1 мужская, 2 женская,
    // 3 дактилическая, 4 гипердактилическая. Строка ложится в размер или нет именно по нему
    this.clausFilter = 0;
    this.clausOn = 0;
    this.posFilter = "";
    // '' = все
    // тональность и смысловая категория кандидата (КартаСлов): в отличие от клаузулы это
    // свойство самого кандидата, поэтому фильтр здесь и осмыслен
    this.moodFilter = "";
    this.moodOn = "";
    this.semFilter = "";
    this.semOn = "";
    this.moodMap = /* @__PURE__ */ new Map();
    this.semMap = /* @__PURE__ */ new Map();
    this.stash = [];
    this.stashOpen = false;
    this.stashHost = null;
    // рифмы, близкие по смыслу: множество семантически связанных слов текущего слова
    this.relatedWords = /* @__PURE__ */ new Set();
    this.semanticOnly = false;
    this.compAll = [];
    this.consAll = [];
    // кэши на текущее слово+ударение
    this.assonAll = [];
    this.allitAll = [];
    // аллитерации (по началу слова, ударение не нужно)
    // вид «все»: раскрытость секций (запоминается на сессию) и постраничность каждой
    this.sectionOpen = {};
    this.sectionShown = {};
    // раскрытость подразделов «Ассоциаций» по ключу секции (на сессию)
    this.semOpen = {};
    // история слов для кнопки «назад» (провал в рифму двойным кликом создаёт цепочку)
    this.navStack = [];
    this.navPos = -1;
    this.navigating = false;
    // true во время перехода назад — чтобы не писать в историю
    // генератор-пасхалка «фристайл»; категории и слои — множественный выбор (мин. один активен)
    this.genCats = /* @__PURE__ */ new Set(["n"]);
    this.genTiers = /* @__PURE__ */ new Set([0]);
    // 0 базовая, 1 частотная; по умолчанию базовая
    this.genCount = 1;
    this.genWords = [];
    this.genHost = null;
    this.genDefs = new Map();
    // «мешок без повторов»: перемешанный пул, курсор и ключ выбранных категорий+слоёв
    this.genBag = [];
    this.genBagPos = 0;
    this.genBagKey = "";
    this.resultsHost = null;
    // фильтры+список звукового раздела — перерисовываем только его
    this.copyTimers = /* @__PURE__ */ new Set();
    this.loadSeq = 0;
    this.soundEpoch = 0;
    this.soundCacheKey = "";
    this.soundCacheList = null;
    this.lastCopied = "";
    this.lastCopiedAt = 0;
    this.plugin = plugin;
    this.loadFilters();
    this.shown = PAGE;
  }
  getViewType() {
    return VIEW_TYPE_RHYMES;
  }
  getDisplayText() {
    return t("panelTitle");
  }
  getIcon() {
    return "feather";
  }
  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass("rr-panel");
    const head = root.createDiv({ cls: "rr-head" });
    const search = head.createDiv({ cls: "rr-search" });
    setIcon(search.createSpan({ cls: "rr-search-icon" }), "search");
    this.inputEl = search.createEl("input", {
      cls: "rr-input",
      attr: { type: "text", placeholder: t("searchPlaceholder"), enterkeyhint: "search", spellcheck: "false" }
    });
    this.registerDomEvent(this.inputEl, "keydown", (e) => {
      if (e.key === "Enter") {
        void this.showWord(this.inputEl.value);
        if (Platform.isMobile)
          this.inputEl.blur();
      }
    });
    this.registerDomEvent(this.inputEl, "input", () => this.updateClear());
    this.clearBtn = search.createSpan({ cls: "rr-clear" });
    setIcon(this.clearBtn, "x");
    this.clearBtn.setAttr("aria-label", t("clearSearch"));
    this.registerDomEvent(this.clearBtn, "click", () => this.clearSearch());
    this.registerDomEvent(document, "keydown", (e) => {
      if (e.code !== "Space" || this.tab !== "gen")
        return;
      const ae = activeDocument.activeElement;
      if (!ae || !this.containerEl.contains(ae))
        return;
      // instanceOf вместо instanceof: панель могут вынести в отдельное окно, а там
      // свои конструкторы DOM, и обычная проверка на класс промахнётся
      if (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || (ae.instanceOf(HTMLElement) && ae.isContentEditable))
        return;
      e.preventDefault();
      this.rollGen();
    });
    this.bodyEl = root.createDiv({ cls: "rr-body" });
    const ro = new ResizeObserver(() => this.fitTabs());
    ro.observe(this.bodyEl);
    this.register(() => ro.disconnect());
    if (Platform.isMobile)
      this.registerSwipe();
    this.updateClear();
    this.renderBody();
  }
  /** Показать/скрыть × очистки по наличию текста в поле. */
  updateClear() {
    let _a;
    (_a = this.clearBtn) == null ? void 0 : _a.toggleClass("is-shown", this.inputEl.value.length > 0);
  }
  /** Очистить поиск: пустое слово, сброс истории, фокус в поле. */
  clearSearch() {
    this.inputEl.value = "";
    this.loadSeq++;
    this.query = "";
    this.parts = [];
    this.word = "";
    this.navStack = [];
    this.navPos = -1;
    this.clearFilters();
    this.updateClear();
    this.renderBody();
    this.inputEl.focus();
  }
  /** Фокус в поле поиска (при открытии панели пустой — чтобы сразу печатать). */
  focusSearch() {
    let _a, _b;
    (_a = this.inputEl) == null ? void 0 : _a.focus();
    (_b = this.inputEl) == null ? void 0 : _b.select();
  }
  /** Свайп влево/вправо по телу панели — соседний раздел (только мобильный). */
  registerSwipe() {
    let sx = 0, sy = 0, st = 0;
    this.registerDomEvent(this.bodyEl, "touchstart", (e) => {
      const tp = e.touches[0];
      sx = tp.clientX;
      sy = tp.clientY;
      st = Date.now();
    });
    this.registerDomEvent(this.bodyEl, "touchend", (e) => {
      const tp = e.changedTouches[0];
      const dx = tp.clientX - sx, dy = tp.clientY - sy;
      if (Date.now() - st < 500 && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 2) {
        this.cycleTab(dx < 0 ? 1 : -1);
      }
    });
  }
  /** Точка входа: показать слово (из двойного Ctrl+C, меню, команды, инпута или двойного клика по чипу). */
  async showWord(raw: string, targetTab?: TabId) {
    let _a, _b;
    const query = parseQuery(raw);
    if (!query)
      return;
    if (targetTab)
      this.tab = targetTab;
    this.query = query;
    this.word = stripStress(query.split(" ").pop());
    this.parts = [];
    this.multiPick = ["", ""];
    this.multiPickStress = [-1, -1];
    this.multiColShown = [PAGE, PAGE];
    if (query.includes(" ")) this.tab = "multi";
    this.inputEl.value = this.query;
    this.updateClear();
    if (!this.navigating && this.navStack[this.navPos] !== this.query) {
      this.navStack = this.navStack.slice(0, this.navPos + 1);
      this.navStack.push(this.query);
      this.navPos = this.navStack.length - 1;
    }
    // \u043F\u0430\u0441\u0445\u0430\u043B\u043A\u0430 \u0436\u0438\u0432\u0451\u0442 \u0434\u043E \u043F\u0435\u0440\u0435\u0437\u0430\u043F\u0443\u0441\u043A\u0430: \u0432 data.json \u043D\u0435 \u043F\u0438\u0448\u0435\u043C, \u0441\u043B\u043E\u0432\u043E \u0432\u0432\u043E\u0434\u044F\u0442 \u0437\u0430\u043D\u043E\u0432\u043E
    if (this.query === "\u0444\u0440\u0438\u0441\u0442\u0430\u0439\u043B")
      this.plugin.genUnlocked = true;
    this.soundKind = this.soundKindPref;
    this.shown = PAGE;
    // всё, что ниже, идёт через ожидания: словарь, блочные толкования, формы. Пока они
    // идут, слово могли сменить — такой показ обязан прекратиться, иначе в панели
    // окажутся рифмы к одному слову и значения к другому
    const seq = ++this.loadSeq;
    const dict = this.plugin.dict;
    if (dict.status !== "ready") {
      this.renderStatus(t("dictLoading"));
      await dict.load();
      if (seq !== this.loadSeq)
        return;
      // сюда попадаем, если слово запросили раньше, чем догрузилась первая волна;
      // про сломанные личные словари и недостающие файлы словаря узнаём тут же
      this.plugin.warnBadDicts();
      this.plugin.warnMissingShards();
    }
    if (dict.status === "missing" || dict.status === "error") {
      this.renderMissing();
      return;
    }
    if (isEnglishWord(this.word)) {
      this.clearRussianWordData();
      this.translations = dict.translationsFor(this.word);
      // У английского запроса нет русских рифм до выбора перевода: показываем перевод,
      // а двойной клик по русскому варианту уже возвращает обычный режим рифмовника.
      this.tab = "meaning";
      this.renderBody();
      return;
    }
    this.translations = null;
    this.parts = readPhrase(dict, query, w => this.plugin.getUserStress(w));
    this.word = this.parts[this.parts.length - 1].word;
    if (this.parts.length === 1 && !query.includes("\u0301")) {
      if (this.navStack[this.navPos] === query) this.navStack[this.navPos] = this.word;
      this.query = this.word;
      this.inputEl.value = this.word;
    }
    const variants = dict.lookup(this.word);
    this.variants = variants != null ? variants : [];
    const last = this.parts[this.parts.length - 1];
    this.stress = last.stress != null && last.stress >= 0 ? last.stress : this.variants[0]?.s ?? null;
    if (this.stress === null && countSyllables(this.word) === 1) {
      for (let i = 0; i < this.word.length; i++) {
        if (VOWELS.includes(this.word[i])) {
          this.stress = i;
          break;
        }
      }
    }
    if (this.parts.length === 1) this.parts[0].stress = this.stress;
    this.localSyns = dict.localSynDicts(this.word);
    this.associations = dict.associationsFor(this.word);
    this.metagrams = dict.metagramsFor(this.word);
    this.anagrams = dict.anagramsFor(this.word);
    const [defs, forms, reading, pronunciation] = await Promise.all([
      dict.definitionsFor(this.word), dict.formsFor(this.word), dict.readingFor(this.word), dict.pronunciationFor(this.word)
    ]);
    if (seq !== this.loadSeq)
      return;
    this.pronunciation = pronunciation;
    this.reading = reading;
    this.allDefinitions = defs;
    this.allForms = forms;
    this.englishTranslations = dict.englishTranslationsFor(this.word);
    this.phrases = dict.phrasesFor(this.word);
    this.idioms = dict.idiomsFor(this.word);
    this.proverbs = dict.proverbsFor(this.word);
    this.applyReading();
    this.loadRhymes();
    this.ensureValidTab();
    if (this.query === "\u0444\u0440\u0438\u0441\u0442\u0430\u0439\u043B") {
      this.tab = "gen";
      this.genWords = [];
    } else if (this.tab === "gen") {
      const content = this.availableTabs().filter((x) => x !== "gen");
      if (content.length > 0)
        this.tab = content[0];
    }
    this.renderBody();
  }
  /** Старые русские результаты не должны просвечивать под английским переводом. */
  clearRussianWordData() {
    this.pronunciation = [];
    this.relations.clear();
    this.allForms = null;
    this.allDefinitions = null;
    this.reading = {articles: [], lemma: null};
    this.variants = [];
    this.stress = null;
    this.all = [];
    this.compAll = [];
    this.consAll = [];
    this.assonAll = [];
    this.allitAll = [];
    this.synonyms = null;
    this.localSyns = [];
    this.antonyms = null;
    this.hypernyms = null;
    this.hyponyms = null;
    this.related = null;
    this.associations = null;
    this.metagrams = null;
    this.anagrams = null;
    this.definitions = null;
    this.englishTranslations = null;
    this.forms = null;
    this.phrases = null;
    this.idioms = null;
    this.proverbs = null;
    this.relatedWords.clear();
    this.homophones = null;
    this.grammarMap.clear();
    this.styleMap.clear();
    this.moodMap.clear();
    this.semMap.clear();
  }
  loadRhymes() {
    this.sectionShown = {};
    // списки под словом сменились — объединение, посчитанное для прежнего слова, недействительно
    this.soundEpoch++;
    this.allitAll = this.plugin.dict.alliterationsFor(this.word);
    if (this.stress === null) {
      // без ударения рифм не собрать, но аллитерации собраны — пометы им всё равно нужны
      this.all = [];
      this.compAll = [];
      this.consAll = [];
      this.assonAll = [];
    } else {
      const sounds = this.plugin.dict.soundsFor(this.word, this.stress);
      this.all = sounds.rhymes;
      this.compAll = sounds.compound;
      this.consAll = sounds.conson;
      this.assonAll = sounds.asson;
    }
    this.loadTraits();
  }
  /**
   * Пометы всех кандидатов сразу. Считаем здесь, а не в passesFilter: фильтр вызывается на
   * каждую перерисовку и на каждое слово списка, а поиск пометы — двоичный поиск плюс, при
   * промахе, обращение к леммам. Списка нет — карты пустые, и капсулы не появятся.
   */
  loadTraits() {
    this.moodMap = /* @__PURE__ */ new Map();
    this.semMap = /* @__PURE__ */ new Map();
    const dict = this.plugin.dict;
    const wantMood = !!dict.sentiment;
    const wantSem = !!dict.semantics;
    this.grammarMap.clear();
    this.styleMap.clear();
    if (!wantMood && !wantSem && !dict.styles)
      return;
    for (const arr of [this.all, this.compAll, this.consAll, this.assonAll, this.allitAll]) {
      for (const e of arr) {
        if (dict.styles) this.styleMap.set(e, dict.stylesOf(e.word, e.s));
        if (wantMood && !this.moodMap.has(e.word))
          this.moodMap.set(e.word, dict.sentimentOf(e.word));
        if (wantSem && !this.semMap.has(e.word))
          this.semMap.set(e.word, dict.semanticsOf(e.word));
      }
    }
  }
  /** Подпись значения фильтра категорий: сборные группы своих подписей в SEM_LABEL не имеют. */
  semFilterLabel(code: string) {
    if (code === SEM_CONCRETE_ALL)
      return t("semConcreteAll");
    if (code === SEM_ABSTRACT_ALL)
      return t("semAbstractAll");
    return SEM_LABEL()[code] || "";
  }
  /** Выбор в меню помет. Как и остальные фильтры — липкий, с перемоткой списка в начало. */
  setTrait(which: "mood" | "sem", value: string) {
    if (which === "mood")
      this.moodFilter = value;
    else
      this.semFilter = value;
    this.shown = PAGE;
    this.saveFilters();
    this.redrawFilters();
  }
  /** Категория кандидата с учётом сборных групп «конкретное»/«абстрактное». */
  semMatches(word: string, want: string) {
    const code = this.semMap.get(word);
    if (!code)
      return false;
    if (want === SEM_CONCRETE_ALL)
      return !SEM_ABSTRACT.includes(code);
    if (want === SEM_ABSTRACT_ALL)
      return SEM_ABSTRACT.includes(code);
    return code === want;
  }
  /** Текущая вкладка опустела на новом слове/ударении — уйти на первую непустую. */
  ensureValidTab() {
    let _a;
    const tabs = this.availableTabs();
    if (!tabs.includes(this.tab))
      this.tab = (_a = tabs[0]) != null ? _a : "rhymes";
  }
  /** Виды созвучий, у которых есть данные, — для меню «качество» внутри «Рифм». */
  availableKinds(): [SoundKind, string][] {
    const kinds: [SoundKind, string][] = [];
    if (this.all.some((e) => e.exact))
      kinds.push(["exact", t("kindExact")]);
    if (this.all.some((e) => !e.exact))
      kinds.push(["near", t("tabNear")]);
    if (this.compAll.length > 0)
      kinds.push(["compound", t("tabCompound")]);
    if (this.consAll.length > 0)
      kinds.push(["conson", t("tabConson")]);
    if (this.assonAll.length > 0)
      kinds.push(["asson", t("tabAsson")]);
    return kinds;
  }
  /**
   * Список для текущего вида: конкретный вид или «все» — объединение без повторов,
   * сильные сверху. Результат держим до смены слова, ударения или вида: за одну отрисовку
   * список спрашивают четыре раза, и в виде «все» это была бы четырёхкратная склейка
   * тысяч слов. Возвращённый массив только читают — сортируют уже копию (см. filtered).
   */
  soundList(): RhymeEntry[] {
    const ck = `${this.soundEpoch}:${this.soundKind}`;
    if (this.soundCacheKey === ck && this.soundCacheList)
      return this.soundCacheList;
    const list = this.buildSoundList();
    this.soundCacheKey = ck;
    this.soundCacheList = list;
    return list;
  }
  buildSoundList(): RhymeEntry[] {
    switch (this.soundKind) {
      case "exact":
        return this.all.filter((e) => e.exact);
      case "near":
        return this.all.filter((e) => !e.exact);
      case "compound":
        return this.compAll;
      case "conson":
        return this.consAll;
      case "asson":
        return this.assonAll;
      case "allit":
        return this.allitAll;
      default: {
        const seen = /* @__PURE__ */ new Set<string>();
        const out: RhymeEntry[] = [];
        const push = (arr: RhymeEntry[]) => {
          for (const e of arr) {
            if (seen.has(e.word))
              continue;
            seen.add(e.word);
            out.push(e);
          }
        };
        push(this.all.filter((e) => e.exact));
        push(this.all.filter((e) => !e.exact));
        push(this.compAll);
        push(this.consAll);
        push(this.assonAll);
        push(this.allitAll);
        return out;
      }
    }
  }
  hasWord() {
    return this.word.length > 0;
  }
  /** Перезапросить данные текущего слова (после подключения личного словаря). */
  refresh() {
    if (this.word)
      void this.showWord(this.query || this.word);
  }
  /** Непустые разделы в визуальном порядке — для кнопок и циклической навигации. */
  availableTabs() {
    if (isEnglishWord(this.word))
      return ["meaning"] as TabId[];
    const list: TabId[] = [];
    if (this.stress === null) {
      list.push("rhymes");
    } else if (this.all.length > 0 || this.compAll.length > 0 || this.consAll.length > 0 || this.assonAll.length > 0 || this.allitAll.length > 0) {
      list.push("rhymes");
    }
    // пока вторая волна не приехала, про формы и толкования ничего не известно — вкладку
    // держим доступной, иначе до неё нельзя было бы дотянуться, чтобы её же и загрузить
    if (this.pronunciation.length || !this.plugin.dict.heavyReady() || this.definitions && this.definitions.groups.length > 0 || this.forms && this.forms.rows.length > 0 || this.englishTranslations && this.englishTranslations.groups.length > 0)
      list.push("meaning");
    const hasSem = this.relations.size > 0 || this.localSyns.length > 0 || this.synonyms && this.synonyms.groups.length > 0 || this.antonyms && this.antonyms.groups.length > 0 || this.hypernyms && this.hypernyms.groups.length > 0 || this.hyponyms && this.hyponyms.groups.length > 0 || this.related && this.related.groups.length > 0 || this.idioms && this.idioms.items.length > 0 || this.phrases && this.phrases.items.length > 0 || this.proverbs && this.proverbs.items.length > 0 || this.associations && this.associations.groups.length > 0 || this.homophones || this.metagrams && this.metagrams.groups.length > 0 || this.anagrams && this.anagrams.groups.length > 0;
    if (hasSem)
      list.push("assoc");
    list.push("multi");
    if (this.plugin.genUnlocked)
      list.push("gen");
    return list;
  }
  /** Ctrl+←/→: переход к соседнему доступному разделу (циклически). */
  cycleTab(dir: number) {
    if (!this.hasWord())
      return;
    const tabs = this.availableTabs();
    const i = tabs.indexOf(this.tab);
    const next = tabs[(Math.max(i, 0) + dir + tabs.length) % tabs.length];
    if (next === this.tab)
      return;
    this.tab = next;
    this.shown = PAGE;
    this.renderBody();
  }
  /** Клик по гласной: сменить ударение (и запомнить, если оно не словарное по умолчанию). */
  setStress(i: number) {
    let _a, _b;
    if (this.stress === i)
      return;
    this.stress = i;
    if (this.parts.length === 1) this.parts[0].stress = i;
    this.applyReading();
    this.plugin.setUserStress(this.word, i === ((_b = (_a = this.variants[0]) == null ? void 0 : _a.s) != null ? _b : -1) ? null : i);
    this.soundKind = this.soundKindPref;
    this.shown = PAGE;
    this.loadRhymes();
    this.ensureValidTab();
    this.renderBody();
  }
  // Разбор уже в памяти, переключение ударения синхронно обновляет обе вкладки.
  applyReading() {
    const dict = this.plugin.dict, w = this.word;
    const r = selectReading(this.reading, this.stress);
    this.forms = r.forms(this.allForms);
    this.definitions = r.definitions(this.allDefinitions);
    this.synonyms = r.links("synonyms", dict.synonymsFor(w));
    this.antonyms = r.links("antonyms", dict.antonymsFor(w));
    this.hypernyms = r.links("hypernyms", dict.hypernymsFor(w));
    this.hyponyms = r.links("hyponyms", dict.hyponymsFor(w));
    this.related = r.related(dict.relatedFor(w));
    this.relations = dict.relationsFor(w, this.stress);
    this.homophones = dict.homophonesFor(w, this.stress);
    this.buildRelatedSet();
  }
  /** Множество семантически связанных слов текущего слова — для подсветки «осмысленных» рифм. */
  buildRelatedSet() {
    const set = /* @__PURE__ */ new Set<string>();
    const w0 = this.word;
    const add = (s: Synonyms | null) => {
      if (!s)
        return;
      for (const g of s.groups)
        for (const w of g) {
          if (w === w0 || w.includes(w0) || w0.includes(w) || looksSameRoot(w, w0))
            continue;
          set.add(w);
        }
    };
    add(this.synonyms);
    add(this.antonyms);
    add(this.hypernyms);
    add(this.hyponyms);
    add(this.related);
    add(this.associations);
    this.relations.forEach(add);
    this.relatedWords = set;
  }
  passesFilter(e: RhymeEntry, skip?: "style" | "grammar" | "pos") {
    if (this.semanticOnly && !this.relatedWords.has(e.word))
      return false;
    if (lexCat(e.f) >= this.plugin.settings.lexLevel)
      return false;
    if (this.sylFilter === 4 && e.syl < 4)
      return false;
    if (this.sylFilter >= 1 && this.sylFilter <= 3 && e.syl !== this.sylFilter)
      return false;
    if (this.clausOn) {
      const c = clausula(e);
      if (this.clausOn === 4 ? c < 4 : c !== this.clausOn)
        return false;
    }
    if (skip !== "pos" && this.posFilter && !this.posFilter.includes(e.p))
      return false;
    if (skip !== "grammar" && skip !== "pos" && this.grammarFilter && this.plugin.dict.grammar && !this.matchesGrammar(e, this.grammarFilter))
      return false;
    if (skip !== "style" && this.styleFilter && this.plugin.dict.styles && !(this.styleMap.get(e) & this.styleFilter))
      return false;
    if (this.moodOn && this.moodMap.get(e.word) !== this.moodOn)
      return false;
    if (this.semOn && !this.semMatches(e.word, this.semOn))
      return false;
    return true;
  }
  filtered() {
    return this.soundList().filter((e) => this.passesFilter(e)).sort(displayCmp);
  }
  /**
   * Клаузула самого слова. Ею всё и определяется: рифма ищется от ударной гласной,
   * поэтому у каждой найденной рифмы окончание будет ровно такой же длины.
   */
  wordClausula() {
    return this.stress === null ? 0 : clausulaOf(this.word, this.stress);
  }
  /**
   * Есть ли в текущем списке окончания разной длины. Ответ «нет» — обычное дело: рифмы,
   * созвучия и ассонансы подбираются от ударной гласной, поэтому клаузула у них у всех
   * ровно такая же, как у самого слова. Разнобой даёт только список аллитераций (он
   * собран по началу слова) и, значит, вид «все».
   */
  clausSpread() {
    const list = this.soundList();
    if (list.length === 0)
      return false;
    const first = clausula(list[0]);
    return list.some((e) => clausula(e) !== first);
  }
  /**
   * Сколько кандидатов текущего списка попадает в каждое значение пометы. По этому и строится
   * меню: предлагать «светлые», когда светлых в списке нет, — способ показать пустую выдачу.
   * Неразмеченные слова не считаются нигде: КартаСлов покрывает около 40% списка рифм по
   * тональности и 30% по категориям, и это честнее показать числом рядом с пунктом.
   */
  traitCounts(map: Map<string, string>, keys: string[]) {
    const counts = /* @__PURE__ */ new Map<string, number>();
    for (const e of this.soundList()) {
      const code = map.get(e.word);
      if (!code || !keys.includes(code))
        continue;
      counts.set(code, (counts.get(code) || 0) + 1);
    }
    return counts;
  }
  /**
   * Фильтры выдачи липкие: пишешь строку в размер — «2 слога» и часть речи держатся
   * при переходе к следующему слову. Сбрасывает их только
   * кнопка в ряду фильтров и очистка поиска.
   */
  clearFilters() {
    this.grammarFilter = 0;
    this.styleFilter = 0;
    this.sylFilter = 0;
    this.clausFilter = 0;
    this.clausOn = 0;
    this.posFilter = "";
    this.moodFilter = "";
    this.moodOn = "";
    this.semFilter = "";
    this.semOn = "";
    this.semanticOnly = false;
    this.soundKindPref = "all";
    this.soundKind = "all";
    this.shown = PAGE;
    this.saveFilters();
  }
  /** Фильтры живут в data.json и переживают перезапуск; значения проверяем — файл правят руками. */
  loadFilters() {
    const s = this.plugin.settings;
    this.sylFilter = Number.isInteger(s.filterSyl) && s.filterSyl >= 0 && s.filterSyl <= 4 ? s.filterSyl : 0;
    this.clausFilter = Number.isInteger(s.filterClaus) && s.filterClaus >= 0 && s.filterClaus <= 4 ? s.filterClaus : 0;
    this.styleFilter = t("styleNames").split("|").some((_, i) => 1 << i === s.filterStyle) ? s.filterStyle : 0;
    this.posFilter = normalizePos(s.filterPos);
    this.grammarFilter = validGrammar(s.filterGrammar, this.posFilter);
    // data.json правят руками, поэтому вид созвучия сверяем со списком, а не верим на слово
    const isKind = (v: string): v is SoundKind => KIND_KEYS.includes(v);
    this.soundKindPref = isKind(s.filterKind) ? s.filterKind : "all";
    this.soundKind = this.soundKindPref;
    this.moodFilter = MOOD_FILTER_KEYS.includes(s.filterMood) ? s.filterMood : "";
    this.semFilter = SEM_FILTER_KEYS.includes(s.filterSem) ? s.filterSem : "";
    this.semanticOnly = s.filterSemantic === true;
  }
  /** Запомнить фильтры — как и слои лексики, пишем на каждый клик по фильтру. */
  saveFilters() {
    const s = this.plugin.settings;
    s.filterSyl = this.sylFilter;
    s.filterClaus = this.clausFilter;
    s.filterPos = this.posFilter;
    s.filterStyle = this.styleFilter;
    s.filterGrammar = this.grammarFilter;
    s.filterKind = this.soundKindPref;
    s.filterMood = this.moodFilter;
    s.filterSem = this.semFilter;
    s.filterSemantic = this.semanticOnly;
    void this.plugin.saveSettings();
  }
  /** Есть ли что сбрасывать (слой лексики — глобальная настройка, её не трогаем). */
  filtersActive() {
    return !!this.grammarFilter || !!this.styleFilter || this.sylFilter !== 0 || this.clausFilter !== 0 || this.posFilter !== "" ||
      this.moodFilter !== "" || this.semFilter !== "" || this.semanticOnly || this.soundKindPref !== "all";
  }
  extraFilterCount() {
    let n = 0;
    if (this.soundKindPref !== "all") n++;
    if (this.sylFilter !== 0) n++;
    if (this.clausFilter !== 0) n++;
    if (this.grammarFilter) n++;
    if (this.styleFilter) n++;
    if (this.moodFilter !== "" || this.semFilter !== "") n++;
    if (this.semanticOnly) n++;
    return n;
  }
  redrawFilters() {
    if (this.filterRedraw)
      this.filterRedraw();
    else
      this.renderSoundResults();
  }
  /** Пусто: если виноваты фильтры — предложить сброс прямо в сообщении. */
  renderEmpty(host: HTMLElement) {
    const box = host.createDiv({ cls: "rr-status", text: t("noRhymes") });
    if (!this.filtersActive())
      return;
    const btn = box.createEl("button", { cls: "rr-fclear", text: t("resetFilters") });
    btn.title = t("resetFiltersHint");
    btn.addEventListener("click", () => {
      this.clearFilters();
      this.renderSoundResults();
    });
  }
  renderStatus(msg: string) {
    this.stopPronunciation();
    this.bodyEl.empty();
    // ссылки на вычищенные узлы держать нельзя: копилка дорисовывает себя по месту,
    // и с оторванным хостом она рисовалась бы в никуда
    this.resultsHost = null;
    this.filterRedraw = null;
    this.stashHost = null;
    this.bodyEl.createDiv({ cls: "rr-status", text: msg });
  }
  /** Экран «нет словаря»: пояснение + кнопка скачивания с прогрессом (мобильный/новая установка). */
  renderMissing() {
    this.bodyEl.empty();
    this.resultsHost = null;
    this.stashHost = null;
    const box = this.bodyEl.createDiv({ cls: "rr-missing" });
    box.createDiv({ cls: "rr-status", text: t("dictMissing") });
    const btn = box.createEl("button", { cls: "rr-add-btn", text: t("dlDict") });
    const prog = box.createDiv({ cls: "rr-dl-progress" });
    btn.addEventListener("click", () => void this.downloadFromPanel(btn, prog));
    // «нет словаря» — не всегда «нет ничего»: чаще оборвалась закачка. Список показывает,
    // что уже лежит на диске, и докачивать придётся не всё
    this.renderShardBox(box);
  }
  /**
   * Свёрнутый список файлов словаря. Тот же, что в настройках, но замечают недостачу
   * именно тут: вкладка пуста, и вопрос «а всё ли скачалось» возникает в панели, а не
   * в настройках. Читается с диска, поэтому заголовок и строки появляются после ответа.
   */
  renderShardBox(host: HTMLElement) {
    const box = host.createEl("details", { cls: "rr-shards-box" });
    const sum = box.createEl("summary", { cls: "rr-shards-sum", text: t("invFiles") });
    const listEl = box.createDiv({ cls: "rr-shards" });
    listEl.createDiv({ cls: "rr-shard-note", text: t("invLoading") });
    void this.plugin.dict.inventory().then((inv) => {
      const have = inv.filter((s) => s.present && !s.broken).length;
      sum.setText(`${t("invFiles")}: ${have}/${inv.length}`);
      listEl.empty();
      renderShardList(listEl, inv, false);
    });
  }
  /**
   * Строка копилки — свёрнутый блок под разделами, как список файлов словаря. Пустая копилка
   * не рисуется вовсе: она наполняется сама, и до первого взятого слова её быть не должно.
   */
  renderStashRow() {
    const host = this.stashHost;
    if (!host)
      return;
    host.empty();
    if (this.stash.length === 0)
      return;
    const box = host.createEl("details", { cls: "rr-stash-box" });
    box.open = this.stashOpen;
    box.addEventListener("toggle", () => {
      this.stashOpen = box.open;
    });
    box.createEl("summary", { cls: "rr-stash-sum", text: `${t("stashTitle")}: ${this.stash.length}` });
    const listEl = box.createDiv({ cls: "rr-stash" });
    for (const w of this.stash) {
      const chip = listEl.createSpan({ cls: "rr-chip rr-stash-chip", text: w });
      chip.title = t("stashRemoveHint") + dragHint();
      // Из копилки слово можно утащить в текст, не меняя сам список.
      this.attachDrag(chip, w);
      // обычный клик по слову внутри копилки убирает его из списка
      chip.addEventListener("click", () => this.stashRemove(w));
    }
    const row = box.createDiv({ cls: "rr-stash-actions" });
    const ins = row.createEl("button", { cls: "rr-fbtn", text: t("stashInsert") });
    ins.addEventListener("click", () => this.insertList(this.stashText()));
    const copy = row.createEl("button", { cls: "rr-fbtn", text: t("stashCopy") });
    copy.addEventListener("click", () => {
      void this.writeClipboard(this.stashText()).then((ok) => {
        new Notice(ok ? t("stashCopied") + this.stash.length : t("copyFail"));
      });
    });
    const clr = row.createEl("button", { cls: "rr-fclear", text: t("stashClear") });
    clr.addEventListener("click", () => this.stashClear());
  }
  /**
   * Вписать в заметку многострочный текст (копилку, список рифм). Отдельно от insertWord:
   * тот подменяет слово под курсором — за этим его и зовут из чипа, — а списку надо встать
   * на место курсора и ничего не съесть. С новой строки, если в текущей уже что-то есть.
   */
  insertList(text: string) {
    if (!text)
      return;
    const editor = this.plugin.getEditor();
    if (!editor) {
      new Notice(t("noEditor"));
      return;
    }
    // не в позицию курсора, а в конец его строки: курсор может стоять посреди слова,
    // и вставка на месте разрезала бы его пополам
    const at = editor.getCursor("to");
    const line = editor.getLine(at.line);
    const end = { line: at.line, ch: line.length };
    const out = (line.trim() ? "\n" : "") + text + "\n";
    editor.replaceRange(out, end, end);
    const lines = out.split("\n");
    editor.setCursor({ line: at.line + lines.length - 1, ch: lines[lines.length - 1].length });
    if (!Platform.isMobile)
      editor.focus();
    new Notice(t("stashInserted") + text.split("\n").length);
  }
  /** Скачивание словаря по кнопке с экрана «нет словаря». */
  async downloadFromPanel(btn: HTMLButtonElement, prog: HTMLElement) {
    btn.disabled = true;
    prog.setText(t("dlProgress"));
    const res = await this.plugin.downloadDict((done, total) => prog.setText(`${t("dlProgress")} ${done}/${total}`));
    if (res.ok) {
      // часть файлов могла не дойти: словарь при этом работает, но молчать об этом нельзя
      if (res.failed.length)
        new Notice(t("dlFailedFiles") + res.failed.join(", "), 1e4);
      if (this.word)
        await this.showWord(this.query || this.word);
      else
        this.renderBody();
    } else {
      btn.disabled = false;
      prog.setText(t("dlFailed"));
    }
  }
  /**
   * Копилка — слова, которые пользователь явно отложил правой кнопкой мыши.
   * Копирование, вставка и перетаскивание её не меняют: эти жесты отвечают только
   * за своё прямое действие и больше не имеют скрытого побочного эффекта.
   * Живёт до перезапуска: это черновик под одну песню, а не данные, которым место в data.json
   * и в синхронизации.
   */
  stashAdd(w: string) {
    const word = stripStress(w);
    if (!word)
      return;
    // повтор поднимаем наверх, а не заводим второй: список читается как «что я набрал»
    const at = this.stash.indexOf(word);
    if (at >= 0)
      this.stash.splice(at, 1);
    this.stash.unshift(word);
    if (this.stash.length > STASH_MAX)
      this.stash.length = STASH_MAX;
    this.renderStashRow();
  }
  stashRemove(w: string) {
    const at = this.stash.indexOf(w);
    if (at >= 0)
      this.stash.splice(at, 1);
    this.renderStashRow();
  }
  stashClear() {
    this.stash = [];
    this.renderStashRow();
  }
  /** Копилка списком: по слову в строке — так её и кладут в заметку. */
  stashText() {
    return this.stash.join("\n");
  }
  /** Копировать слово в буфер с уведомлением — «Скопировано» только при реальном успехе. */
  copyWord(w: string) {
    // двойной клик по чипу = провал в слово, но первый его клик уже скопировал. Копию
    // не отменяем (буфер и должен держать это слово), а второе уведомление подряд гасим
    const again = w === this.lastCopied && Date.now() - this.lastCopiedAt < COPY_NOTICE_MS;
    this.lastCopied = w;
    this.lastCopiedAt = Date.now();
    void this.writeClipboard(w).then((ok) => {
      if (!ok)
        new Notice(t("copyFail"));
      else if (!again)
        new Notice(t("copied") + w);
    });
  }
  /** Async Clipboard, иначе фолбэк execCommand: мобильный webview часто отклоняет
   * navigator.clipboard (тем более из setTimeout) — без фолбэка копия молча терялась. */
  async writeClipboard(w: string) {
    try {
      if (typeof navigator.clipboard?.writeText === "function") {
        await navigator.clipboard.writeText(w);
        return true;
      }
    } catch {
      // буфер обмена может быть недоступен (нет разрешения, старый webview) — ниже запасной путь
    }
    try {
      const ta = activeDocument.body.createEl("textarea");
      ta.value = w;
      ta.addClass("rr-copy-proxy");
      ta.select();
      const ok = activeDocument.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
  /**
   * Вставить слово/фразу в заметку: заменить выделение, иначе слово под курсором
   * (то самое, к которому искали рифму), иначе просто вписать на место курсора.
   */
  insertWord(text: string) {
    const editor = this.plugin.getEditor();
    if (!editor) {
      new Notice(t("noEditor"));
      return;
    }
    let from = editor.getCursor("from");
    let to = editor.getCursor("to");
    if (!editor.getSelection()) {
      const range = editor.wordAt(from);
      if (range && /[а-яёА-ЯЁ]/.test(editor.getRange(range.from, range.to))) {
        from = range.from;
        to = range.to;
      }
    }
    const out = /^[А-ЯЁ]/.test(editor.getRange(from, to)) ? text.charAt(0).toUpperCase() + text.slice(1) : text;
    editor.replaceRange(out, from, to);
    editor.setCursor({ line: from.line, ch: from.ch + out.length });
    if (!Platform.isMobile)
      editor.focus();
    new Notice(t("inserted") + out, 1500);
  }
  /**
   * Долгое нажатие по слову (телефон, где нет Alt) — вставка в заметку. Возвращает флаг
   * fired: клик, который webview пришлёт следом за нажатием, надо погасить.
   */
  attachLongPressInsert(el: HTMLElement, text: string) {
    const state = { fired: false };
    let press: number | null = null, px = 0, py = 0;
    /*
     * Таймеры ставим и гасим в окне самой панели (containerEl.win). Не activeWindow:
     * это окно, случайно оказавшееся в фокусе на момент вызова, — а панель могли
     * вынести в отдельное окно, и тогда таймер уехал бы не туда. И не window: он
     * всегда главное окно, что для вынесенной панели так же неверно.
     */
    const cancelPress = () => {
      if (press !== null) {
        this.containerEl.win.clearTimeout(press);
        this.copyTimers.delete(press);
        press = null;
      }
    };
    el.addEventListener(
      "touchstart",
      (e: TouchEvent) => {
        const tp = e.touches[0];
        px = tp.clientX;
        py = tp.clientY;
        state.fired = false;
        cancelPress();
        press = this.containerEl.win.setTimeout(() => {
          if (press !== null)
            this.copyTimers.delete(press);
          press = null;
          state.fired = true;
          this.insertWord(text);
        }, LONG_PRESS_MS);
        this.copyTimers.add(press);
      },
      { passive: true }
    );
    el.addEventListener(
      "touchmove",
      (e: TouchEvent) => {
        const tp = e.touches[0];
        if (Math.abs(tp.clientX - px) > LONG_PRESS_SLOP || Math.abs(tp.clientY - py) > LONG_PRESS_SLOP)
          cancelPress();
      },
      { passive: true }
    );
    el.addEventListener("touchend", () => cancelPress());
    el.addEventListener("touchcancel", () => {
      cancelPress();
      state.fired = false;
    });
    return state;
  }
  /**
   * Перетаскивание слова в заметку. Ничего своего тут не нужно: редактор Obsidian —
   * обычный приёмник html5-перетаскивания и вставляет text/plain ровно в ту точку, куда
   * бросили. Поэтому мышью слово можно положить в середину строки, чего не умеют ни
   * копия, ни Alt+клик (тот подменяет слово под курсором).
   */
  attachDrag(el: HTMLElement, text: string) {
    el.setAttr("draggable", "true");
    el.addEventListener("dragstart", (e: DragEvent) => {
      if (!e.dataTransfer)
        return;
      e.dataTransfer.setData("text/plain", text);
      e.dataTransfer.effectAllowed = "copy";
      el.addClass("is-dragging");
    });
    el.addEventListener("dragend", () => {
      el.removeClass("is-dragging");
    });
  }
  /** Правая кнопка откладывает слово в копилку, не открывая контекстное меню Obsidian. */
  attachStashAction(el: HTMLElement, text: string) {
    el.addEventListener("contextmenu", (e: MouseEvent) => {
      // contextmenu бывает и после долгого касания; кнопка 2 отсекает этот мобильный случай
      if (e.button !== 2)
        return;
      e.preventDefault();
      e.stopPropagation();
      this.stashAdd(text);
    });
  }
  /** Клик — копировать, Alt+клик или долгое нажатие — вставить в заметку (без поиска по двойному клику). */
  attachCopyInsert(el: HTMLElement, text: string) {
    const lp = this.attachLongPressInsert(el, text);
    this.attachDrag(el, text);
    this.attachStashAction(el, text);
    el.addEventListener("click", (e: MouseEvent) => {
      if (lp.fired) {
        lp.fired = false;
        return;
      }
      if (e.altKey)
        this.insertWord(text);
      else
        this.copyWord(text);
    });
  }
  /**
   * Клик — копировать, двойной клик — искать рифмы к этому слову. Копия срабатывает
   * сразу: раньше она ждала 200 мс, чтобы двойной клик не копировал, и эта задержка
   * висела на каждом взятом слове. Двойной клик теперь просто копирует то слово, в
   * которое проваливается, — второе уведомление гасит copyWord.
   */
  attachWordActions(el: HTMLElement, word: string, searchWord = word) {
    const lp = this.attachLongPressInsert(el, word);
    this.attachDrag(el, word);
    this.attachStashAction(el, word);
    el.addEventListener("click", (e: MouseEvent) => {
      if (lp.fired) {
        lp.fired = false;
        return;
      }
      if (e.altKey)
        this.insertWord(word);
      else
        this.copyWord(word);
    });
    el.addEventListener("dblclick", () => void this.showWord(searchWord));
  }
  /** Погасить отложенные таймеры копирования (при закрытии панели или перерисовке). */
  cancelCopyTimers() {
    for (const id of this.copyTimers)
      this.containerEl.win.clearTimeout(id);
    this.copyTimers.clear();
  }
  async onClose() {
    this.generationSeq++;
    this.stopPronunciation();
    this.cancelCopyTimers();
  }
  /** Вернуться к предыдущему слову цепочки (кнопка «назад»). */
  goBack() {
    if (this.navPos <= 0)
      return;
    this.navPos--;
    this.navigating = true;
    void this.showWord(this.navStack[this.navPos]).finally(() => {
      this.navigating = false;
    });
  }
  /** Слово крупно; каждая гласная кликабельна — клик переносит ударение. */
  renderWordHeader() {
    const posLabel = POS_LABEL();
    if (this.navPos > 0) {
      const back = this.bodyEl.createEl("button", { cls: "rr-back" });
      setIcon(back, "arrow-left");
      back.setAttr("aria-label", t("back") + this.navStack[this.navPos - 1]);
      back.addEventListener("click", () => this.goBack());
    }
    const wrap = this.bodyEl.createDiv({ cls: "rr-word" });
    if (this.tab === "multi") {
      this.parts.forEach((part, n) => {
        if (n) wrap.appendText(" ");
        const token = wrap.createSpan({ cls: "rr-token" });
        for (let i = 0; i < part.word.length; i++) {
          const ch = part.word[i];
          if (!VOWELS.includes(ch)) {
            token.appendText(ch);
            continue;
          }
          const active = i === part.stress;
          const vowel = token.createSpan({
            cls: "rr-vowel" + (active ? " is-stressed" : ""),
            text: active && ch !== "ё" ? ch + "\u0301" : ch
          });
          vowel.title = t("multiStress");
          vowel.addEventListener("click", () => {
            part.stress = active ? -1 : i;
            this.shown = PAGE;
            this.renderBody();
          });
        }
      });
      return;
    }
    const multiSyl = countSyllables(this.word) > 1;
    for (let i = 0; i < this.word.length; i++) {
      const ch = this.word[i];
      if (VOWELS.includes(ch)) {
        const isActive = i === this.stress;
        const sp = wrap.createSpan({
          cls: "rr-vowel" + (isActive ? " is-stressed" : ""),
          text: isActive && multiSyl && ch !== "\u0451" ? ch + "\u0301" : ch
        });
        sp.setAttr("title", t("vowelHint"));
        const idx = i;
        sp.addEventListener("click", () => this.setStress(idx));
      } else {
        wrap.appendText(ch);
      }
    }
    const active = this.variants.find((x) => x.s === this.stress);
    if (active && posLabel[active.p])
      wrap.createSpan({ cls: "rr-pos", text: " \xB7 " + posLabel[active.p] });
    // клаузула самого слова: рифмы к нему все будут такими же, значит это и есть ответ
    // на вопрос «во что ложится строка». Пишем «женская рифма», а не одно прилагательное:
    // рядом стоит часть речи, и «женская» читалось бы как род
    const claus = this.wordClausula();
    if (claus > 0) {
      const sp = wrap.createSpan({ cls: "rr-claus", text: " \xB7 " + CLAUS_LABEL()[Math.min(claus, 4)] + " " + t("clausRhyme") });
      sp.setAttr("title", t("clausHint"));
    }
    const others = this.variants.filter((x) => x.s !== this.stress);
    if (others.length > 0) {
      const alt = this.bodyEl.createDiv({ cls: "rr-alt" });
      alt.appendText(t("also"));
      others.forEach((o, k) => {
        if (k > 0)
          alt.appendText(", ");
        const label = markStress(this.word, o.s) + (posLabel[o.p] ? ` \xB7 ${posLabel[o.p]}` : "");
        const a = alt.createSpan({ cls: "rr-alt-link", text: label });
        a.addEventListener("click", () => this.setStress(o.s));
      });
    }
  }
  /** Ряд больших кнопок-разделов (Рифмы · Значение · Ассоциации [· Генератор]); без данных — приглушены. */
  renderTabs(avail: Set<TabId>) {
    const tabsWrap = this.bodyEl.createDiv({ cls: "rr-bigtabs" });
    const row = tabsWrap.createDiv({ cls: "rr-bigtab-row" });
    const defs: [TabId, string][] = [
      ["rhymes", t("tabRhymes")],
      ["meaning", t("tabMeaning")],
      ["assoc", t("tabAssoc")],
      ["multi", t("tabMulti")]
    ];
    if (this.plugin.genUnlocked)
      defs.push(["gen", t("tabGen")]);
    for (const [id, label] of defs) {
      const enabled = avail.has(id);
      const b = row.createEl("button", {
        cls: "rr-bigtab" + (this.tab === id ? " is-active" : "") + (enabled ? "" : " is-disabled"),
        text: label
      });
      if (enabled) {
        b.addEventListener("click", () => {
          if (this.tab === id)
            return;
          this.tab = id;
          this.shown = PAGE;
          this.renderBody();
        });
      }
    }
    this.fitTabs();
  }
  /** Подписи кнопок не влезают в строку (телефон, узкий сайдбар) — перестроить ряд в сетку 2×2. */
  fitTabs() {
    const row = this.bodyEl.querySelector(".rr-bigtab-row");
    if (!row)
      return;
    row.removeClass("is-grid");
    const tight = Array.from(row.children).some((b) => b.scrollWidth > b.clientWidth);
    row.toggleClass("is-grid", tight);
  }
  renderBody() {
    this.multiPaintCols = null;
    this.multiIndex = null;
    this.generatedBox = null;
    this.generationSeq++;
    this.multiDictBox = null;
    this.multiPhraseHits = null;
    this.stopPronunciation();
    this.cancelCopyTimers();
    this.bodyEl.empty();
    this.resultsHost = null;
    this.stashHost = null;
    if (!this.word) {
      if (!this.plugin.genUnlocked) {
        this.bodyEl.createDiv({ cls: "rr-status", text: t("emptyHint") });
        // копилку очистка поиска не трогает: набранное за сессию не должно пропадать
        // от того, что вы стёрли слово в поле
        this.stashHost = this.bodyEl.createDiv();
        this.renderStashRow();
        return;
      }
      this.renderTabs(/* @__PURE__ */ new Set<TabId>(["gen"]));
      if (this.tab === "gen")
        this.renderGenerator();
      else
        this.bodyEl.createDiv({ cls: "rr-status", text: t("emptyHint") });
      return;
    }
    this.renderWordHeader();
    this.renderTabs(new Set(this.availableTabs()));
    // копилка — над содержимым раздела, а не внутри: слова берут и из «Ассоциаций» тоже
    this.stashHost = this.bodyEl.createDiv();
    this.renderStashRow();
    // чего-то из словаря нет на диске — говорим об этом прямо под разделами, свёрнутой
    // строкой: приглушённая вкладка сама по себе причину не объясняет. Всё на месте —
    // строки нет вовсе, чтобы не мозолить глаза
    if (this.plugin.dict.missingShards.length > 0)
      this.renderShardBox(this.bodyEl);
    if (isEnglishWord(this.word)) {
      this.renderTranslations();
      return;
    }
    if (this.tab === "multi") {
      this.resultsHost = this.bodyEl.createDiv({ cls: "rr-results" });
      void this.renderMulti(this.resultsHost);
      return;
    }
    if (this.tab === "meaning") {
      this.renderDefinitions();
      return;
    }
    if (this.tab === "assoc") {
      this.renderSemantics();
      return;
    }
    if (this.tab === "gen") {
      this.renderGenerator();
      return;
    }
    if (this.stress === null) {
      this.bodyEl.createDiv({ cls: "rr-status", text: t("notFoundManual") });
      return;
    }
    this.resultsHost = this.bodyEl.createDiv({ cls: "rr-results" });
    this.renderSoundResults();
  }
  async renderMulti(host: HTMLElement) {
    const status = host.createDiv({ cls: "rr-status" });
    const missing = this.parts.find(p => p.stress === null);
    if (missing) {
      status.setText(t("multiMissing") + "«" + missing.word + "»");
      const tail = this.parts.slice(-2);
      if (this.parts.length < 3 || tail.some(p => p.stress === null) || !tail.some(p => p.stress >= 0)) return;
    }
    if (countSyllables(this.query) < 2) return status.setText(t("multiShort"));
    if (!this.parts.some(p => p.stress >= 0)) return status.setText(t("multiStress"));
    if (!missing) status.remove();
    if (!missing) this.renderLexScale(host, () => this.refreshMultiLex());
    this.multiDictBox = host.createDiv({ cls: "rr-multi-dict" });
    this.multiPhraseHits = null;
    this.multiPhraseEmpty = "";
    this.paintMultiPhrases();
    if (!missing) {
      this.generatedBox = host.createDiv({ cls: "rr-multi-auto" });
      this.generatedBox.createDiv({ cls: "rr-multi-count", text: t("multiGenerating") });
      this.renderMultiBuild(host);
    }
    const seq = this.loadSeq;
    const index = await this.plugin.dict.multiIndex();
    if (seq !== this.loadSeq || this.resultsHost !== host) return;
    this.multiIndex = index;
    this.refreshGenerated();
    if (!index.size) {
      this.multiPhraseHits = [];
      this.multiPhraseEmpty = t("multiNone");
      this.paintMultiPhrases();
      return;
    }
    this.multiPhraseHits = findPhrases(index, this.parts);
    this.multiPhraseEmpty = "";
    this.shown = PAGE;
    this.paintMultiPhrases();
  }
  /** Фраза проходит слой лексики, если каждое известное словарю слово не реже выбранного слоя. */
  multiPhraseLexOk(text: string) {
    return text.split(" ").every((word) => {
      const variants = this.plugin.dict.lookup(word);
      if (!variants?.length)
        return true;
      const f = Math.max(...variants.map((v) => v.f));
      return lexCat(f) < this.plugin.settings.lexLevel;
    });
  }
  paintMultiPhrases() {
    const dictBox = this.multiDictBox;
    if (!dictBox)
      return;
    dictBox.empty();
    if (this.multiPhraseEmpty) {
      dictBox.createDiv({ cls: "rr-status", text: this.multiPhraseEmpty });
      return;
    }
    if (!this.multiPhraseHits) {
      dictBox.createDiv({ cls: "rr-status", text: t("multiLoading") });
      return;
    }
    const matches = this.multiPhraseHits.filter((hit) => this.multiPhraseLexOk(hit.text));
    if (matches.length) {
      this.showPhraseGroup(dictBox, t("multiCount"), matches, 8);
      return;
    }
    if (!this.multiIndex) return;
    const { tail, loose, hidden } = alternatives(this.multiIndex, this.parts, this.multiPhraseHits, text => this.multiPhraseLexOk(text));
    if (tail.length) {
      const label = this.parts.slice(-2).map(p => markStress(p.word, p.stress ?? -1)).join(" ");
      this.showPhraseGroup(dictBox, t("multiTail") + " «" + label + "»", tail, 4);
    }
    if (loose.length) this.showPhraseGroup(dictBox, t("multiLoose"), loose, 4);
    if (hidden.length) this.showPhraseGroup(dictBox, t("multiHidden"), hidden, 4);
    if (!tail.length && !loose.length && !hidden.length && !this.parts.some(p => p.stress === null))
      dictBox.createDiv({ cls: "rr-status", text: t("multiEmpty") });
  }
  showPhraseGroup(host: HTMLElement, title: string, hits: PhraseHit[], initial: number) {
    host.createDiv({ cls: "rr-multi-count", text: title + " · " + hits.length });
    const list = host.createDiv({ cls: "rr-list" });
    const hint = t("chipHint");
    const append = (from: number, size: number) => {
      const end = Math.min(from + size, hits.length);
      for (const hit of hits.slice(from, end)) {
        const chip = list.createSpan({ cls: "rr-chip", text: hit.label });
        chip.title = hint;
        this.attachWordActions(chip, hit.text);
      }
      if (end === hits.length) return;
      const more = list.createEl("button", { cls: "rr-more", text: t("showMore") + " (" + (hits.length - end) + ")" });
      more.addEventListener("click", () => {
        more.remove();
        append(end, PAGE_MORE);
      });
    };
    append(0, initial);
  }
  private refreshGenerated() {
    const box = this.generatedBox, index = this.multiIndex;
    if (!box || !index) return;
    const id = ++this.generationSeq, query = this.loadSeq;
    const current = () => id === this.generationSeq && query === this.loadSeq && box === this.generatedBox;
    const parts = this.parts.map(p => ({...p}));
    const level = this.plugin.settings.lexLevel;
    box.empty();
    box.createDiv({cls:"rr-multi-count", text:t("multiGenerating")});
    this.generation = generateRhymes(this.plugin.dict, index, parts, level, current).then(({pairs,singles}) => {
      if (!current()) return;
      box.empty();
      if (pairs.length) this.showPhraseGroup(box, t("multiPairs"), pairs, 6);
      if (singles.length) this.showPhraseGroup(box, t("multiSingles"), singles, 6);
      if (!pairs.length && !singles.length) box.createDiv({cls:"rr-multi-count", text:t("multiNoGenerated")});
    }).catch((error: unknown) => {
      if (!current()) return;
      console.error("Russian Rhymes: generation failed", error);
      box.setText(t("multiGenerateFailed"));
    });
  }
  refreshMultiLex() {
    this.shown = PAGE;
    this.multiColShown = [PAGE, PAGE];
    this.paintMultiPhrases();
    this.refreshGenerated();
    this.multiPaintCols?.();
  }
  /** Два столбца рифм: взгляд цепляется за слово слева и ищет пару справа. */
  renderMultiBuild(host: HTMLElement) {
    this.multiPaintCols = null;
    const slots = this.multiSlots();
    if (slots.length < 2)
      return;
    const box = host.createDiv({ cls: "rr-multi-build" });
    box.createDiv({ cls: "rr-multi-title", text: t("multiBuild") });
    const tools = box.createDiv({ cls: "rr-multi-tools" });
    const sylBtn = tools.createEl("button", {
      cls: "rr-fbtn rr-multi-syl",
      type: "button",
      text: this.multiSameSyl ? t("multiSameSyl") : t("multiAnySyl")
    });
    const pair = box.createDiv({ cls: "rr-multi-pair" });
    const cols = box.createDiv({ cls: "rr-multi-cols" });
    // Источники не зависят от выбранной пары и фильтров. Не сканируем
    // словарь повторно при каждом клике и движении ползунка.
    const sources = [this.multiLeftRhymes(slots[0]), this.multiRightRhymes(slots[1])];
    const columns = slots.map(() => cols.createDiv({ cls: "rr-multi-col" }));
    const paint = (n: 0 | 1) => {
      const col = columns[n];
      col.empty();
      const words = this.multiColWords(slots[n], n, sources[n]);
      if (this.multiPick[n] && !words.some(e => e.word === this.multiPick[n] && e.s === this.multiPickStress[n])) {
        this.multiPick[n] = "";
        this.multiPickStress[n] = -1;
      }
      this.renderMultiCol(col, slots[n], n, words, pair, () => paint(1));
    };
    const paintCols = () => {
      paint(0);
      paint(1);
      this.paintMultiPair(pair);
    };
    this.multiPaintCols = paintCols;
    sylBtn.addEventListener("click", () => {
      this.multiSameSyl = !this.multiSameSyl;
      this.multiColShown = [PAGE, PAGE];
      sylBtn.setText(this.multiSameSyl ? t("multiSameSyl") : t("multiAnySyl"));
      paintCols();
    });
    paintCols();
  }
  multiSlots() {
    const stressed = this.parts.filter((p) => p.stress >= 0);
    if (stressed.length >= 2)
      return [stressed[0], stressed[stressed.length - 1]];
    return stressed;
  }
  multiRightTargetSyl() {
    const slots = this.multiSlots();
    const rightSelf = countSyllables(slots[1].word);
    if (!this.multiPick[0])
      return rightSelf;
    const leftSyl = countSyllables(this.multiPick[0]);
    return Math.max(leftSyl === 1 ? 2 : leftSyl, rightSelf);
  }
  multiFitsQuery(query: Part, word: string, stress: number) {
    const q = rhymeKey(query.word, query.stress as number);
    const c = rhymeKey(word, stress);
    if (!q.key || !c.key)
      return false;
    return tailSimilarity(encodeKey(q.key), encodeKey(c.key)) >= RHYME_MIN;
  }
  /** Рифмы к слову с восстановленной ё: «пошёл» остаётся у «чёл», «хотел» — у «чел». */
  multiRhymes(part: Part) {
    const dict = this.plugin.dict;
    const forms = [part.word];
    if (part.word.includes("ё"))
      forms.push(part.word.replace(/ё/g, "е"));
    const seen = new Set<string>([part.word, part.word.replace(/ё/g, "е")]);
    const out: RhymeEntry[] = [];
    for (const form of forms) {
      for (const e of dict.soundsFor(form, part.stress as number).rhymes) {
        const word = e.word;
        if (seen.has(word) || seen.has(e.word))
          continue;
        if (form !== part.word && !this.multiFitsQuery(part, word, e.s))
          continue;
        seen.add(word);
        out.push(e);
      }
    }
    out.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || (b.exact ? 1 : 0) - (a.exact ? 1 : 0) || (b.rank ?? b.f) - (a.rank ?? a.f));
    return out;
  }
  multiCollectRhymes(part: Part, seen: Set<string>, out: RhymeEntry[]) {
    for (const e of this.multiRhymes(part)) {
      if (seen.has(e.word))
        continue;
      seen.add(e.word);
      out.push(e);
    }
  }
  multiLeftRhymes(part: Part) {
    const seen = new Set<string>([part.word]);
    const source: RhymeEntry[] = [];
    const near = new Set<string>();
    const stem = stressedClosedSyllable(part.word, part.stress as number);
    if (stem) this.multiCollectRhymes({ word: stem.text, stress: stem.stress }, seen, source);
    const full = this.multiRhymes(part);
    const exact = new Set(full.map(e => e.word));
    const open = stressedOpenSyllable(part.word, part.stress as number);
    if (open) {
      for (const e of this.multiRhymes({ word: open.text, stress: open.stress })) {
        if (seen.has(e.word)) continue;
        if (!exact.has(e.word)) near.add(e.word);
        seen.add(e.word);
        source.push(e);
      }
    }
    const selfClausula = clausulaOf(part.word, part.stress as number);
    for (const e of full) {
      if (seen.has(e.word) || clausula(e) !== selfClausula) continue;
      seen.add(e.word);
      source.push(e);
    }
    return { source, near };
  }
  multiRightRhymes(part: Part) {
    const seen = new Set<string>([part.word, part.word.replace(/ё/g, "е")]);
    const source: RhymeEntry[] = [];
    const near = new Set<string>();
    this.multiCollectRhymes(part, seen, source);
    for (const swap of stressedSonorantSwaps(part.word, part.stress as number)) {
      for (const e of this.multiRhymes({ word: swap.text, stress: swap.stress })) {
        const syl = stressedSyllable(e.word, e.s);
        if (seen.has(e.word) || !syl || syl.text !== swap.text) continue;
        seen.add(e.word);
        near.add(e.word);
        source.push(e);
      }
    }
    return { source, near };
  }
  multiColWords(part: Part, n: 0 | 1, { source, near }: { source: RhymeEntry[]; near: Set<string> }) {
    const dict = this.plugin.dict;
    const variant = dict.lookup(part.word)?.find((v) => v.s === part.stress);
    const self: RhymeEntry = {
      word: part.word,
      s: part.stress as number,
      f: variant?.f ?? 0,
      p: variant?.p ?? "",
      syl: countSyllables(part.word),
      exact: true
    };
    const target = n === 0 ? self.syl : this.multiRightTargetSyl();
    const rhymes = source.filter((e) => {
      if (lexCat(e.f) >= this.plugin.settings.lexLevel)
        return false;
      return !this.multiSameSyl || n === 0 || Math.abs(e.syl - target) <= 1;
    });
    const lifted = liftNearRhymes(rhymes, near);
    lifted.sort((a, b) => Math.abs(a.syl - target) - Math.abs(b.syl - target));
    return [self, ...lifted.filter((e) => e.word !== self.word)];
  }
  multiSylLabel(n: number) {
    if (n === 1)
      return t("multiSyl1");
    if (n >= 2 && n <= 4)
      return n + t("multiSyl234");
    return n + t("multiSyl5");
  }
  // Тот же расчёт, что под собранной парой. Повтор последнего слова
  // доступен в обычной группе, но не занимает место в подсказках.
  bestPairWords(words: RhymeEntry[], part: Part) {
    const score = phraseScorer(this.parts);
    const matches: { entry: RhymeEntry; score: number }[] = [];
    for (const entry of words) {
      if (entry.word === part.word) continue;
      const assembled = this.multiAssembled(entry);
      if (!assembled) continue;
      const result = score(assembled);
      if (result.ok) matches.push({ entry, score: result.score });
    }
    return matches.sort((a,b) => b.score - a.score || b.entry.f - a.entry.f)
      .slice(0, 10).map(m => m.entry);
  }
  renderMultiCol(col: HTMLElement, part: Part, n: 0 | 1, words: RhymeEntry[], pair: HTMLElement, paintRight: () => void) {
    const best = n === 1 && this.multiPick[0] ? this.bestPairWords(words, part) : [];
    const target = n === 0 ? countSyllables(part.word) : this.multiRightTargetSyl();
    col.createDiv({
      cls: "rr-multi-col-head",
      text: markStress(part.word, part.stress as number) + " · " + this.multiSylLabel(target) + " · " + words.length
    });
    const list = col.createDiv({ cls: "rr-multi-col-list" });
    const hint = t("multiPickHint");
    const paint = () => {
      list.empty();
      const groups = new Map<number, RhymeEntry[]>();
      for (const e of words) {
        if (best.includes(e)) continue;
        const bucket = groups.get(e.syl);
        if (bucket)
          bucket.push(e);
        else
          groups.set(e.syl, [e]);
      }
      const order = [...groups.keys()].sort((a, b) => Math.abs(a - target) - Math.abs(b - target) || a - b);
      if (best.length) {
        groups.set(-1, best);
        order.unshift(-1);
      }
      let hidden = 0;
      for (const syl of order) {
        const group = groups.get(syl)!;
        list.createDiv({ cls: "rr-multi-syl-head", text: syl === -1 ? t("multiBest") : this.multiSylLabel(syl) });
        for (const e of group.slice(0, this.multiColShown[n])) {
          const lc = lexCat(e.f);
          const chip = list.createSpan({
            cls: `rr-chip rr-multi-word rr-lex${lc}` + (syl === -1 ? " is-best" : "") + (this.multiPick[n] === e.word ? " is-picked" : ""),
            text: markStress(e.word, e.s)
          });
          chip.title = hint;
          this.attachDrag(chip, e.word);
          this.attachStashAction(chip, e.word);
          chip.addEventListener("click", () => {
            this.multiPick[n] = e.word;
            this.multiPickStress[n] = e.s;
            for (const other of list.querySelectorAll(".rr-multi-word"))
              other.classList.toggle("is-picked", other === chip);
            if (n === 0) {
              this.multiColShown[1] = PAGE;
              paintRight();
            }
            this.paintMultiPair(pair);
          });
          chip.addEventListener("dblclick", () => void this.showWord(e.word));
        }
        hidden += Math.max(0, group.length - this.multiColShown[n]);
      }
      if (!hidden)
        return;
      const more = list.createEl("button", {
        cls: "rr-more",
        text: t("showMore") + " (" + hidden + ")"
      });
      more.addEventListener("click", () => {
        this.multiColShown[n] += PAGE_MORE;
        paint();
      });
    };
    paint();
  }
  multiAssembled(candidate?: RhymeEntry): Part[] | null {
    const left = this.multiPick[0], right = candidate?.word ?? this.multiPick[1];
    if (!left || !right)
      return null;
    const slots = this.multiSlots();
    if (slots.length < 2)
      return null;
    const i0 = this.parts.indexOf(slots[0]);
    const i1 = this.parts.lastIndexOf(slots[1]);
    return [
      ...this.parts.slice(0, i0),
      { word: left, stress: this.multiPickStress[0] },
      ...this.parts.slice(i0 + 1, i1),
      { word: right, stress: candidate?.s ?? this.multiPickStress[1] },
      ...this.parts.slice(i1 + 1)
    ];
  }
  paintMultiPair(pair: HTMLElement) {
    pair.empty();
    const assembled = this.multiAssembled();
    if (!assembled) {
      pair.setText(t("multiPairEmpty"));
      pair.removeClass("is-ready");
      pair.removeClass("is-rhyme");
      pair.removeClass("is-miss");
      return;
    }
    pair.addClass("is-ready");
    const text = assembled.map((p) => p.word).join(" ");
    const label = assembled.map((p) => markStress(p.word, p.stress ?? -1)).join(" ");
    const chip = pair.createSpan({ cls: "rr-chip", text: label });
    chip.title = t("chipHint");
    this.attachWordActions(chip, text);
    const scored = scorePhrase(this.parts, assembled);
    const reason = scored.reason === "ok" ? t("multiScoreOk")
      : scored.reason === "sound" ? t("multiScoreSound")
      : scored.reason === "ending" ? t("multiScoreEnding")
      : t("multiScoreMeter");
    pair.createDiv({ cls: "rr-multi-score", text: reason });
    pair.toggleClass("is-rhyme", scored.ok);
    pair.toggleClass("is-miss", !scored.ok);
  }
  /** Шкалу и флажки оставляем в DOM при пересчёте, чтобы не терять перетаскивание и фокус. */
  renderSoundResults() {
    const host = this.resultsHost;
    if (!host) return;
    host.empty();
    const controls = host.createDiv({ cls: "rr-filters" });
    const results = host.createDiv({ cls: "rr-filtered" });
    const refresh = () => {
      this.shown = PAGE;
      this.sectionShown = {};
      redraw();
    };
    this.filterRedraw = refresh;
    this.renderLexScale(controls, refresh);
    const updatePos = this.renderPosChoices(controls, refresh);
    const more = this.renderMoreFilters(controls);
    const bar = controls.createDiv({ cls: "rr-extra-filters" });
    const redraw = () => {
      more.body.empty();
      bar.empty();
      results.empty();
      this.renderFilteredResults(results, bar, more.body);
      updatePos();
      more.update();
    };
    redraw();
  }
  renderMoreFilters(parent: HTMLElement) {
    const trigger = parent.createEl("button", { cls: "rr-fbtn rr-more-toggle", type: "button",
      attr: { "aria-haspopup": "dialog", "aria-expanded": String(this.moreFiltersOpen) } });
    const summary = trigger.createSpan({ cls: "rr-fbtn-label" });
    setIcon(trigger.createSpan({ cls: "rr-fbtn-chev" }), "chevron-down");
    const box = parent.createDiv({ cls: "rr-more-choices", attr: { role: "dialog", "aria-label": t("filterMore") } });
    const head = box.createDiv({ cls: "rr-filter-head" });
    head.createSpan({ text: t("filterMore") });
    const body = box.createDiv({ cls: "rr-more-body" });
    const expanded = (open: boolean) => {
      this.moreFiltersOpen = open;
      trigger.setAttr("aria-expanded", String(open));
      box.hidden = !open;
    };
    expanded(this.moreFiltersOpen);
    trigger.addEventListener("click", () => expanded(!this.moreFiltersOpen));
    return {
      body,
      update: () => {
        const n = this.extraFilterCount();
        summary.setText(n ? t("filterMore") + " · " + n : t("filterMore"));
        trigger.toggleClass("is-set", n > 0);
        trigger.setAttr("aria-label", t("filterMoreHint"));
        trigger.title = t("filterMoreHint");
      }
    };
  }
  renderLexScale(parent: HTMLElement, refresh: () => void) {
    const labels = lexLabels();
    const box = parent.createDiv({ cls: "rr-lex-scale" });
    box.createSpan({ text: t("filterLex") });
    const track = box.createDiv({ cls: "rr-lex-track" });
    const ticks = track.createDiv({ cls: "rr-lex-ticks", attr: { "aria-hidden": "true" } });
    const marks = labels.map(() => ticks.createSpan());
    const slider = track.createEl("input", { cls: "rr-lex-slider", type: "range",
      attr: { min: "1", max: String(labels.length), step: "1", "aria-label": t("filterLex") } });
    const current = box.createSpan({ cls: "rr-lex-current" });
    const paint = (level: number) => {
      const step = level + "/" + labels.length;
      current.setText(step);
      slider.title = box.title = labels[level - 1] + " · " + step;
      slider.setAttr("aria-valuetext", slider.title);
      marks.forEach((mark, i) => mark.toggleClass("is-filled", i < level - 1));
    };
    slider.value = String(this.plugin.settings.lexLevel);
    paint(this.plugin.settings.lexLevel);
    slider.addEventListener("input", () => {
      const level = Number(slider.value);
      if (level === this.plugin.settings.lexLevel) return;
      this.plugin.settings.lexLevel = level;
      paint(level);
      refresh();
    });
    slider.addEventListener("change", () => void this.plugin.saveSettings());
  }
  renderPosChoices(parent: HTMLElement, refresh: () => void) {
    const trigger = parent.createEl("button", { cls: "rr-fbtn rr-pos-toggle", type: "button",
      attr: { "aria-haspopup": "dialog", "aria-expanded": "false" } });
    const summary = trigger.createSpan({ cls: "rr-fbtn-label" });
    setIcon(trigger.createSpan({ cls: "rr-fbtn-chev" }), "chevron-down");
    const box = parent.createDiv({ cls: "rr-pos-choices", attr: { role: "dialog", "aria-label": t("filterPos") } });
    const expanded = (open: boolean) => trigger.setAttr("aria-expanded", String(open));
    // Нативное окно не обрезается границами панели и само закрывается по Escape и клику снаружи.
    const native = typeof box.showPopover === "function";
    if (native) {
      box.popover = "auto";
      trigger.popoverTargetElement = box;
      box.addEventListener("beforetoggle", (event: ToggleEvent) => {
        const open = event.newState === "open";
        expanded(open);
        if (!open) return;
        const rect = trigger.getBoundingClientRect();
        const above = box.win.innerHeight - rect.bottom < 270 && rect.top > box.win.innerHeight / 2;
        const gap = (above ? box.win.innerHeight - rect.top : rect.bottom) + 4;
        box.setCssProps({
          "--rr-pos-left": rect.left + "px",
          "--rr-pos-top": above ? "auto" : gap + "px",
          "--rr-pos-bottom": above ? gap + "px" : "auto",
          "--rr-pos-max": Math.max(1, box.win.innerHeight - gap - 8) + "px"
        });
      });
    } else {
      // Старые WebView без Popover API раскрывают список внутри панели.
      box.hidden = true;
      trigger.addEventListener("click", () => {
        box.hidden = !box.hidden;
        expanded(!box.hidden);
      });
      box.addEventListener("keydown", event => {
        if (event.key === "Escape") close();
      });
    }
    const close = () => {
      if (native) box.hidePopover();
      else box.hidden = true;
      expanded(false);
      trigger.focus();
    };
    const head = box.createDiv({ cls: "rr-filter-head" });
    head.createSpan({ text: t("filterPos") });
    const reset = head.createEl("button", { cls: "rr-pos-reset", text: t("posAll") });
    const grid = box.createDiv({ cls: "rr-pos-grid" });
    const labels = t("posLabels").split("|");
    const short = t("posShort").split("|");
    const choose = (keys: string) => {
      this.posFilter = normalizePos(keys);
      this.grammarFilter = validGrammar(this.grammarFilter, this.posFilter);
      this.saveFilters();
      refresh();
    };
    reset.addEventListener("click", () => { choose(""); close(); });
    const rows = POS_KEYS.map((key, i) => {
      const row = grid.createDiv({ cls: "rr-pos-option", attr: { "data-pos": key } });
      const label = row.createEl("label");
      const check = label.createEl("input", { type: "checkbox", attr: { "aria-label": labels[i] } });
      label.createSpan({ text: labels[i] });
      const count = label.createSpan({ cls: "rr-pos-count" });
      const only = row.createEl("button", { cls: "rr-pos-only", text: t("posOnly"),
        attr: { "aria-label": t("posOnly") + " " + labels[i].toLowerCase() } });
      only.addEventListener("click", () => { choose(key); close(); });
      check.addEventListener("change", () => {
        const active = this.posFilter || POS_KEYS.join("");
        choose(check.checked ? active + key : active.replace(key, ""));
      });
      return { key, row, check, count };
    });
    return () => {
      const except = this.posFilter.length > POS_KEYS.length / 2;
      const selected = short.filter((_, i) => this.posFilter.includes(POS_KEYS[i]) !== except);
      const value = (except ? t("posExcept") + " " : "") + selected.join(", ").toLowerCase();
      summary.setText(value || t("filterPos"));
      trigger.toggleClass("is-set", !!value);
      trigger.setAttr("aria-label", t("filterPos") + " · " + (value || t("posAll")));
      // Считаем до выбора части речи. При смене на «Только» несовместимая
      // грамматика сбросится, совместимые признаки останутся.
      const counts = new Map<string, number>();
      for (const e of this.soundList()) {
        if (!this.passesFilter(e, "pos")) continue;
        if (this.grammarFilter && this.plugin.dict.grammar && validGrammar(this.grammarFilter, e.p) && !this.matchesGrammar(e, this.grammarFilter)) continue;
        counts.set(e.p, (counts.get(e.p) || 0) + 1);
      }
      reset.disabled = !this.posFilter;
      for (const { key, row, check, count } of rows) {
        check.checked = !this.posFilter || this.posFilter.includes(key);
        row.toggleClass("is-excluded", !check.checked);
        count.setText(String(counts.get(key) || 0));
      }
    };
  }
  renderFilteredResults(host: HTMLElement, bar: HTMLElement, extra: HTMLElement) {
    let _a, _b;
    this.cancelCopyTimers();
    const kinds = this.availableKinds();
    this.soundKind = this.soundKindPref;
    if (this.soundKind === "allit") {
      if (this.allitAll.length === 0)
        this.soundKind = "all";
    } else if (this.soundKind !== "all" && !kinds.some(([k]) => k === this.soundKind)) {
      this.soundKind = "all";
    }
    // клаузула — свойство запроса, а не кандидата: рифма ищется от ударной гласной, значит
    // у всех рифм к одному слову окончание одной длины. Различается она только там, где
    // список собран не по хвосту — в аллитерациях и, стало быть, в виде «все». Поэтому
    // фильтр включается сам, а не молча режет выдачу там, где режет либо всё, либо ничего
    const clausVaries = this.clausSpread();
    this.clausOn = clausVaries ? this.clausFilter : 0;
    // а вот тональность и смысловая категория — свойства именно кандидата, поэтому здесь
    // фильтр и осмыслен. Пометы КартаСлов покрывают список не целиком (около 40% и 30%),
    // так что предлагаем только те значения, которые в списке реально есть, и с числом:
    // видно заранее, сколько слов останется. Липкий выбор, которого в списке нет, не
    // действует — иначе выдача была бы пуста, а причина не видна
    const L = this.chipLabels();
    const moodCounts = this.traitCounts(this.moodMap, MOOD_KEYS);
    const semCounts = this.traitCounts(this.semMap, SEM_KEYS);
    const moodOpts: [string, string][] = MOOD_KEYS.filter((k) => moodCounts.has(k))
      .map((k) => [k, `${L.mood[k]} (${moodCounts.get(k)})`]);
    let concrete = 0;
    let abstract = 0;
    for (const [code, n] of semCounts) {
      if (SEM_ABSTRACT.includes(code))
        abstract += n;
      else
        concrete += n;
    }
    const semOpts: [string, string][] = [];
    // сборные «конкретное»/«абстрактное» — ради них слой и брали; предлагаем, только когда
    // в списке есть и то и другое, иначе это тот же «все» под другим именем
    if (concrete > 0 && abstract > 0) {
      semOpts.push([SEM_CONCRETE_ALL, `${t("semConcreteAll")} (${concrete})`]);
      semOpts.push([SEM_ABSTRACT_ALL, `${t("semAbstractAll")} (${abstract})`]);
    }
    for (const k of SEM_KEYS) {
      if (semCounts.has(k))
        semOpts.push([k, `${L.sem[k]} (${semCounts.get(k)})`]);
    }
    this.moodOn = moodOpts.some(([k]) => k === this.moodFilter) ? this.moodFilter : "";
    this.semOn = semOpts.some(([k]) => k === this.semFilter) ? this.semFilter : "";
    const list = this.filtered();
    if (kinds.length >= 2 || this.allitAll.length > 0) {
      const kindOpts: [SoundKind, string][] = [["all", t("kindAll")], ...kinds];
      if (this.allitAll.length > 0)
        kindOpts.push(["allit", t("kindAllit")]);
      const kindBtn = this.filterMenu(
        extra,
        t("kindLabel"),
        (_b = (_a = kindOpts.find(([k]) => k === this.soundKind)) == null ? void 0 : _a[1]) != null ? _b : t("kindAll"),
        this.soundKind !== "all",
        (menu) => {
          for (const [val, label] of kindOpts) {
            menu.addItem(
              (it) => it.setTitle(label).setChecked(this.soundKind === val).onClick(() => {
                this.soundKindPref = val;
                this.shown = PAGE;
                this.saveFilters();
                this.redrawFilters();
              })
            );
          }
        }
      );
      // чем «созвучия» отличаются от «ассонанса», по названию не догадаться — объясняем
      // подсказкой к кнопке; она же меняется вместе с выбранным видом
      kindBtn.title = KIND_HINT()[this.soundKind] || "";
    }
    const sylOpts: [number, string][] = [[0, t("filterAll")], [1, "1"], [2, "2"], [3, "3"], [4, "4+"]];
    this.filterMenu(
      extra,
      t("syllables"),
      optLabel(sylOpts, this.sylFilter),
      this.sylFilter !== 0,
      (menu) => {
        for (const [val, label] of sylOpts) {
          menu.addItem(
            (it) => it.setTitle(label).setChecked(this.sylFilter === val).onClick(() => {
              this.sylFilter = val;
              this.saveFilters();
              this.redrawFilters();
            })
          );
        }
      }
    );
    // капсулу показываем только там, где есть из чего выбирать — как и капсулу вида
    if (clausVaries) {
      const clausOpts: [number, string][] = [
        [0, t("filterAll")],
        [1, t("clausM")],
        [2, t("clausF")],
        [3, t("clausD")],
        [4, t("clausH")]
      ];
      const clausCur = clausOpts.find(([v]) => v === this.clausFilter);
      this.filterMenu(
        extra,
        t("clausLabel"),
        clausCur ? clausCur[1] : t("filterAll"),
        this.clausFilter !== 0,
        (menu) => {
          for (const [val, label] of clausOpts) {
            menu.addItem(
              (it) => it.setTitle(label).setChecked(this.clausFilter === val).onClick(() => {
                this.clausFilter = val;
                this.shown = PAGE;
                this.saveFilters();
                this.redrawFilters();
              })
            );
          }
        }
      );
    }
    if (this.plugin.dict.grammar && grammarFields.some(f => !this.posFilter || this.posFilter.includes(f.pos)))
      this.renderGrammarFilter(extra);
    if (this.plugin.dict.styles) {
      const names = t("styleNames").split("|");
      const selected = this.styleFilter;
      this.filterMenu(extra, t("filterStyle"), names[Math.log2(selected)] || t("filterAll"), !!selected, menu => {
        const choose = (value: number) => {
          this.styleFilter = value;
          this.shown = PAGE;
          this.sectionShown = {};
          this.saveFilters();
          this.redrawFilters();
        };
        menu.addItem(it => it.setTitle(t("filterAll")).setChecked(!selected).onClick(() => choose(0)));
        const entries = this.soundList().filter(e => this.passesFilter(e, "style"));
        names.forEach((name, i) => {
          const flag = 1 << i;
          const count = entries.filter(e => this.styleMap.get(e) & flag).length;
          menu.addItem(it => it.setTitle(`${name} (${count})`).setChecked(selected === flag).onClick(() => choose(flag)));
        });
      });
    }
    // одна капсула на обе пометы: по отдельности они дали бы ряду фильтров ещё две строки
    // на телефоне, а вопрос у них общий — «что это за слово»
    if (moodOpts.length > 0 || semOpts.length > 0) {
      const on: string[] = [];
      if (this.moodOn)
        on.push(L.mood[this.moodOn]);
      if (this.semOn)
        on.push(this.semFilterLabel(this.semOn));
      const traitBtn = this.filterMenu(extra, t("traitLabel"), on.length > 0 ? on.join(", ") : t("filterAll"), on.length > 0, (menu) => {
        const section = (title: string, all: string, opts: [string, string][], which: "mood" | "sem") => {
          menu.addItem((it) => it.setTitle(title).setIsLabel(true));
          menu.addItem((it) => it.setTitle(t("filterAll")).setChecked(all === "").onClick(() => this.setTrait(which, "")));
          for (const [val, label] of opts)
            menu.addItem((it) => it.setTitle(label).setChecked(all === val).onClick(() => this.setTrait(which, val)));
        };
        if (moodOpts.length > 0)
          section(t("traitMood"), this.moodOn, moodOpts, "mood");
        if (semOpts.length > 0) {
          if (moodOpts.length > 0)
            menu.addSeparator();
          section(t("traitSem"), this.semOn, semOpts, "sem");
        }
      });
      traitBtn.title = t("traitHint");
    }
    if (list.some((e) => this.relatedWords.has(e.word)) || this.semanticOnly) {
      const semBtn = extra.createEl("button", { cls: "rr-semtoggle" + (this.semanticOnly ? " is-active" : ""), text: t("semanticOnly") });
      semBtn.title = t("semanticHint");
      semBtn.addEventListener("click", () => {
        this.semanticOnly = !this.semanticOnly;
        this.shown = PAGE;
        this.saveFilters();
        this.redrawFilters();
      });
    }
    if (this.filtersActive()) {
      const clr = bar.createEl("button", { cls: "rr-fclear", text: t("resetFilters") });
      clr.title = t("resetFiltersHint");
      clr.addEventListener("click", () => {
        this.clearFilters();
        this.redrawFilters();
      });
    }
    bar.createSpan({ cls: "rr-count", text: `${list.length}${t("rhymesCount")}` });
    if (this.soundKind === "all" && kinds.length + (this.allitAll.length > 0 ? 1 : 0) >= 2) {
      this.renderKindSections(host, L);
      return;
    }
    const listEl = host.createDiv({ cls: "rr-list" });
    if (list.length === 0) {
      this.renderEmpty(listEl);
      return;
    }
    for (const e of list.slice(0, this.shown))
      this.renderChip(listEl, e, L);
    if (list.length > this.shown) {
      const more = host.createEl("button", { cls: "rr-more", text: `${t("showMore")} (${list.length - this.shown})` });
      more.addEventListener("click", () => {
        this.shown += PAGE_MORE;
        this.renderSoundResults();
      });
    }
  }
  /**
   * Подписи, общие для всех чипов одной отрисовки. Строятся один раз: каждая такая
   * таблица — это 3–12 обращений к moment.locale() внутри t(), а чипов на экране сотни.
   */
  chipLabels(): ChipLabels {
    return {
      pos: POS_LABEL(),
      lex: lexLabels(),
      mood: MOOD_LABEL(),
      sem: SEM_LABEL(),
      hint: `${t("chipHint")} \xB7 ${insertHint()}${dragHint()}${stashHint()}`,
      related: t("relatedHint")
    };
  }
  /** Один чип-слово: клик — копия, двойной — рифмы к нему; класс по лексическому слою. */
  renderChip(container: HTMLElement, e: RhymeEntry, L: ChipLabels) {
    const lc = lexCat(e.f);
    const related = this.relatedWords.has(e.word);
    const chip = container.createSpan({ cls: `rr-chip rr-lex${lc}` + (related ? " rr-related" : ""), text: markStress(e.word, e.s) });
    // пометы показываем только подсказкой: цветом их не покажешь — слои лексики уже
    // заняли и фон, и насыщенность чипа. Незнакомый код пометы (шард новее плагина)
    // пропускаем, иначе в подсказке повисло бы «· undefined»
    const mood = L.mood[this.moodMap.get(e.word) || ""];
    const sem = L.sem[this.semMap.get(e.word) || ""];
    chip.title = `${L.hint}${L.pos[e.p] ? " \xB7 " + L.pos[e.p] : ""} \xB7 ${L.lex[lc]}` +
      `${mood ? " \xB7 " + mood : ""}${sem ? " \xB7 " + sem : ""}` +
      `${related ? " \xB7 " + L.related : ""}`;
    const styles = this.styleMap.get(e);
    if (styles) chip.title += " · " + t("styleNames").split("|").filter((_, i) => styles & (1 << i)).join(", ");
    // у составной рифмы (мне́ бы) двойной клик ведёт к ударному слову: фразы в словаре нет
    this.attachWordActions(chip, e.word, e.word.split(/[ -]/)[0]);
  }
  /** Вид «все»: каждая разновидность (точные/близкие/созвучия/ассонансы) — своя секция с заголовком. */
  renderKindSections(host: HTMLElement, L: ChipLabels) {
    const src: [SoundKind, string, RhymeEntry[]][] = [
      ["exact", t("kindExact"), this.all.filter((e) => e.exact)],
      ["near", t("tabNear"), this.all.filter((e) => !e.exact)],
      ["compound", t("tabCompound"), this.compAll],
      ["conson", t("tabConson"), this.consAll],
      ["asson", t("tabAsson"), this.assonAll],
      ["allit", t("kindAllit"), this.allitAll]
    ];
    let firstKind = null;
    const toRender: [SoundKind, string, RhymeEntry[]][] = [];
    for (const [kind, label, entries] of src) {
      const list = entries.filter((e) => this.passesFilter(e)).sort(displayCmp);
      if (list.length === 0)
        continue;
      if (firstKind === null)
        firstKind = kind;
      toRender.push([kind, label, list]);
    }
    if (toRender.length === 0) {
      this.renderEmpty(host);
      return;
    }
    for (const [kind, label, list] of toRender) {
      const def = kind === "exact" || kind === "near" || kind === "compound" || kind === firstKind;
      this.renderKindSection(host, kind, label, list, def, L);
    }
  }
  /** Одна сворачиваемая секция вида: заголовок со счётчиком; чипы рисуются лениво при раскрытии. */
  renderKindSection(host: HTMLElement, kind: SoundKind, label: string, list: RhymeEntry[], defaultOpen: boolean, L: ChipLabels) {
    let _a;
    const details = host.createEl("details", { cls: "rr-ksec" });
    details.open = (_a = this.sectionOpen[kind]) != null ? _a : defaultOpen;
    const sum = details.createEl("summary", { cls: "rr-ksec-sum" });
    sum.createSpan({ cls: "rr-ksec-label", text: label });
    sum.createSpan({ cls: "rr-ksec-count", text: String(list.length) });
    const body = details.createDiv({ cls: "rr-list" });
    const paint = () => {
      let _a2;
      body.empty();
      const shown = (_a2 = this.sectionShown[kind]) != null ? _a2 : PAGE;
      for (const e of list.slice(0, shown))
        this.renderChip(body, e, L);
      if (list.length > shown) {
        const more = body.createEl("button", { cls: "rr-more", text: `${t("showMore")} (${list.length - shown})` });
        more.addEventListener("click", () => {
          this.sectionShown[kind] = shown + PAGE_MORE;
          paint();
        });
      }
    };
    if (details.open)
      paint();
    details.addEventListener("toggle", () => {
      this.sectionOpen[kind] = details.open;
      if (details.open && body.childElementCount === 0)
        paint();
    });
  }
  /** Кнопка-меню фильтра «подпись: значение ▾»; build наполняет выпадающее меню Obsidian. */
  matchesGrammar(e: RhymeEntry, selected: number) {
    if (!this.grammarMap.has(e)) this.grammarMap.set(e, this.plugin.dict.grammarOf(e));
    return this.grammarMap.get(e).some(mask => (mask & selected) === selected);
  }
  renderGrammarFilter(bar: HTMLElement) {
    const names = t("grammarNames").split("|");
    const selected = this.grammarFilter;
    const summary = names.filter((_, i) => selected & (1 << i)).join(", ");
    this.filterMenu(bar, t("filterGrammar"), summary || t("filterAll"), !!selected, menu => {
      const choose = (value: number) => {
        this.grammarFilter = value;
        this.shown = PAGE;
        this.sectionShown = {};
        this.saveFilters();
        this.redrawFilters();
      };
      menu.addItem(it => it.setTitle(t("filterAll")).setChecked(!selected).onClick(() => choose(0)));
      const list = this.soundList().filter(e => this.passesFilter(e, "grammar")), labels = POS_LABEL();
      let prev = "";
      for (const {pos, start, count, mask} of grammarFields) {
        if (this.posFilter && !this.posFilter.includes(pos)) continue;
        if (prev !== pos) {
          menu.addSeparator();
          menu.addItem(it => it.setTitle(labels[pos]).setIsLabel(true));
          prev = pos;
        }
        const keep = validGrammar(selected, pos) & ~mask;
        for (let i = start; i < start + count; i++) {
          const flag = 1 << i;
          const on = !!(selected & flag);
          const n = list.filter(e => e.p === pos && this.matchesGrammar(e, keep | flag)).length;
          menu.addItem(it => it.setTitle(`${names[i]} (${n})`).setChecked(on)
            .onClick(() => choose(on ? keep : keep | flag)));
        }
      }
    });
  }
  filterMenu(parent: HTMLElement, label: string, value: string, active: boolean, build: (menu: Menu) => void) {
    const btn = parent.createEl("button", { cls: "rr-fbtn" + (active ? " is-set" : "") });
    btn.createSpan({ cls: "rr-fbtn-label", text: active ? label + ":" : label });
    if (active) btn.createSpan({ cls: "rr-fbtn-val", text: value });
    setIcon(btn.createSpan({ cls: "rr-fbtn-chev" }), "chevron-down");
    btn.addEventListener("click", () => {
      const menu = new Menu();
      build(menu);
      const r = btn.getBoundingClientRect();
      menu.showAtPosition({ x: r.left, y: r.bottom + 4 });
    });
    return btn;
  }
  /** Подписи частей речи FreeDict совпадают в обоих направлениях перевода. */
  translationPosLabels(): Record<string, string> {
    const basePos = POS_LABEL();
    return {
      n: basePos.n,
      v: basePos.v,
      adj: basePos.a,
      adv: basePos.d,
      interjection: basePos.i,
      pn: t("transPosProper"),
      phraseologicalunit: t("transPosPhrase"),
      proverb: t("transPosProverb"),
      numeral: t("transPosNumeral"),
      preposition: t("transPosPreposition"),
      pronoun: t("transPosPronoun"),
      suffix: t("transPosSuffix"),
      conjunction: t("transPosConjunction"),
      determiner: t("transPosDeterminer"),
      particle: t("transPosParticle")
    };
  }
  /** Английское слово: русские варианты перевода, каждый ведёт обратно к рифмовнику. */
  renderTranslations() {
    const data = this.translations;
    if (!data || data.groups.length === 0) {
      this.bodyEl.createDiv({ cls: "rr-status", text: t("translationMissing") });
      return;
    }
    const wrap = this.bodyEl.createDiv({ cls: "rr-defs rr-translations" });
    wrap.createDiv({ cls: "rr-def-pos is-wiki", text: t("translationTitle") });
    const labels = this.translationPosLabels();
    const hint = `${t("chipHint")} \xB7 ${insertHint()}${dragHint()}${stashHint()}`;
    for (const group of data.groups) {
      const box = wrap.createDiv({ cls: "rr-def-group" });
      if (group.pos)
        box.createDiv({ cls: "rr-def-pos", text: labels[group.pos] || group.pos });
      const list = box.createDiv({ cls: "rr-list" });
      for (const translation of group.words) {
        const copyText = stripStress(translation);
        const words = copyText.toLowerCase().match(/[а-яё]+(?:-[а-яё]+)*/g) || [];
        const target = words.find((w) => w.length > 2 && !!this.plugin.dict.lookup(w)) ||
          words.find((w) => w.length > 2) || words[0] || "";
        const chip = list.createSpan({ cls: "rr-chip", text: translation });
        chip.title = hint;
        this.attachWordActions(chip, copyText, target || copyText);
      }
    }
    wrap.createDiv({ cls: "rr-def-src", text: t("translationSource") });
  }
  /** Русское слово: английские варианты из обратного индекса FreeDict. */
  renderEnglishTranslations(host: HTMLElement) {
    const data = this.englishTranslations;
    if (!data || data.groups.length === 0)
      return;
    const section = host.createDiv({ cls: "rr-translations" });
    section.createDiv({ cls: "rr-def-pos is-wiki", text: t("translationEnglishTitle") });
    const labels = this.translationPosLabels();
    const hint = `${t("chipHint")} \xB7 ${insertHint()}${dragHint()}${stashHint()}`;
    for (const group of data.groups) {
      const box = section.createDiv({ cls: "rr-def-group" });
      if (group.pos)
        box.createDiv({ cls: "rr-def-pos", text: labels[group.pos] || group.pos });
      const list = box.createDiv({ cls: "rr-list" });
      for (const translation of group.words) {
        const chip = list.createSpan({ cls: "rr-chip", text: translation });
        chip.title = hint;
        this.attachWordActions(chip, translation);
      }
    }
    section.createDiv({ cls: "rr-def-src", text: t("translationSource") });
  }
  /** Сворачиваемые формы и английский перевод — единый блок вверху «Значения». */
  renderForms(host: HTMLElement) {
    const f = this.forms;
    const hasForms = !!f && f.rows.length > 0;
    const hasTranslation = !!this.englishTranslations && this.englishTranslations.groups.length > 0;
    if (!hasForms && !hasTranslation)
      return;
    const details = host.createEl("details", { cls: "rr-forms" });
    details.createEl("summary", {
      cls: "rr-forms-summary",
      text: t("formsTitle") + (f && f.lemma ? " \u2192 " + f.lemma : "")
    });
    if (f && hasForms) {
      const grid = details.createDiv({ cls: "rr-forms-grid" });
      const hint = `${t("chipHint")} \xB7 ${insertHint()}${dragHint()}${stashHint()}`;
      for (const r of f.rows) {
        const row = grid.createDiv({ cls: "rr-form-row" });
        row.createSpan({ cls: "rr-form-label", text: r.label });
        const val = row.createSpan({ cls: "rr-form-val", text: r.form });
        val.title = hint;
        this.attachWordActions(val, stripStress(r.form));
      }
    }
    this.renderEnglishTranslations(details);
  }
  stopPronunciation() {
    this.playing?.pause();
    this.playing?.remove();
    this.playing = null;
  }
  renderPronunciation(host: HTMLElement) {
    const rows = this.pronunciation.filter(([s]) => this.stress === null || s < 0 || s === this.stress);
    if (!rows.length) return;
    const box = host.createDiv({cls: "rr-ipa"});
    box.createDiv({cls: "rr-def-pos", text: t("pronunciation")});
    const seen = new Set<string>(), recordings = new Set<string>();
    for (const [, raw, plural, audio] of rows) {
      const ipa = raw.replace(/^\[|\]$/g, "");
      const label = (plural ? t("pluralIPA") + " " : "") + "[" + ipa + "]";
      if (ipa && !seen.has(label)) box.createDiv({text: label});
      seen.add(label);
      if (!audio || recordings.has(audio[0]) ||
          !/^https:\/\/upload\.wikimedia\.org\/wikipedia\/commons\//.test(audio[1])) continue;
      recordings.add(audio[0]);
      const row = box.createDiv({cls:"rr-ipa-audio"});
      const btn = row.createEl("button", {text:t("playPronunciation")});
      row.createEl("a", {text:t("commons"), attr:{
        href:"https://commons.wikimedia.org/wiki/File:" + encodeURIComponent(audio[0]),
        target:"_blank", rel:"noopener noreferrer"
      }});
      const status = row.createSpan({attr: {"aria-live":"polite"}});
      btn.addEventListener("click", async () => {
        this.stopPronunciation();
        status.setText("");
        // Ни запроса, ни элемента audio до явного клика.
        const player = this.playing = box.createEl("audio");
        player.src = audio[1];
        try {
          await player.play();
        } catch {
          if (this.playing === player) status.setText(t("audioFailure"));
        }
      });
    }
  }
  renderDefinitions() {
    // формы и толкования — это ~360 МБ, они грузятся только когда сюда зашли
    const dict = this.plugin.dict;
    if (!dict.heavyReady()) {
      if (dict.heavyStatus === "error") {
        this.bodyEl.createDiv({ cls: "rr-status", text: t("defsFailed") });
        return;
      }
      this.bodyEl.createDiv({ cls: "rr-status", text: t("defsLoading") });
      void dict.loadHeavy().then(() => {
        if (this.tab === "meaning" && this.word)
          this.refresh();
      });
      return;
    }
    const wrap = this.bodyEl.createDiv({ cls: "rr-defs" });
    this.renderPronunciation(wrap);
    this.renderForms(wrap);
    const defs = this.definitions;
    if (!defs)
      return;
    if (defs.lemma !== this.word) {
      wrap.createDiv({ cls: "rr-def-lemma", text: "\u2192 " + defs.lemma });
    }
    for (const group of defs.groups) {
      const g = wrap.createDiv({ cls: "rr-def-group" });
      // личные словари подписаны своим именем, у Викисловаря стояла только часть речи —
      // и выходило, что его название видно лишь в самом низу, под всеми словарями
      const label = group.wiki ? (group.pos ? `${t("defWiki")} \xB7 ${group.pos}` : t("defWiki")) : group.pos;
      if (label)
        g.createDiv({ cls: "rr-def-pos" + (group.wiki ? " is-wiki" : ""), text: label });
      const ol = g.createEl("ol", { cls: "rr-def-list" });
      for (const sense of group.senses) {
        const li = ol.createEl("li");
        this.appendClickableText(li, sense.gloss);
        if (sense.synonyms?.length) {
          li.createDiv({cls: "rr-sense", text: t("tabSynonyms")});
          this.chipGroup(li, sense.synonyms);
        }
        if (sense.examples && sense.examples.length) {
          const exWrap = li.createDiv({ cls: "rr-def-examples" });
          for (const ex of sense.examples) {
            const row = exWrap.createDiv({ cls: "rr-def-ex" });
            this.appendClickableText(row.createSpan({ cls: "rr-def-ex-text" }), ex.text);
            if (ex.ref)
              row.createSpan({ cls: "rr-def-ex-ref", text: " \u2014 " + ex.ref });
          }
        }
      }
    }
    if (defs.etymology) {
      const et = wrap.createDiv({ cls: "rr-def-etym" });
      et.createSpan({ cls: "rr-def-etym-label", text: t("defEtym") + " " });
      et.appendText(defs.etymology);
    }
    wrap.createDiv({ cls: "rr-def-src", text: t("defSource") });
  }
  /** Вписать текст, сделав каждое русское слово кликабельным (клик — искать рифмы/значение к нему). */
  appendClickableText(parent: HTMLElement, text: string) {
    const re = /[а-яёА-ЯЁ]+(?:-[а-яёА-ЯЁ]+)*/g;
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last)
        parent.appendText(text.slice(last, m.index));
      const word = m[0];
      const span = parent.createSpan({ cls: "rr-defword", text: word });
      const lp = this.attachLongPressInsert(span, word);
      span.addEventListener("click", (e: MouseEvent) => {
        if (lp.fired) {
          lp.fired = false;
          return;
        }
        if (e.altKey)
          this.insertWord(word);
        else
          void this.showWord(word);
      });
      last = re.lastIndex;
    }
    if (last < text.length)
      parent.appendText(text.slice(last));
  }
  chipGroup(wrap: HTMLElement, words: string[]) {
    const row = wrap.createDiv({ cls: "rr-syn-group" });
    const hint = `${t("chipHint")} \xB7 ${insertHint()}${dragHint()}${stashHint()}`;
    for (const w of words) {
      const chip = row.createSpan({ cls: "rr-chip", text: w });
      chip.title = hint;
      this.attachWordActions(chip, w);
    }
  }
  /** Сворачиваемый подраздел «Ассоциаций»: заголовок + счётчик, тело строит build; раскрытость на сессию. */
  semSection(host: HTMLElement, key: string, title: string, count: number, build: (b: HTMLElement) => void) {
    let _a;
    const details = host.createEl("details", { cls: "rr-ssec" });
    details.open = (_a = this.semOpen[key]) != null ? _a : true;
    const sum = details.createEl("summary", { cls: "rr-ssec-sum" });
    sum.createSpan({ cls: "rr-ssec-label", text: title });
    sum.createSpan({ cls: "rr-ssec-count", text: String(count) });
    build(details.createDiv({ cls: "rr-ssec-body" }));
    details.addEventListener("toggle", () => {
      this.semOpen[key] = details.open;
    });
  }
  /** Смысловой раздел: синонимы, антонимы, фразы и ассоциации под одной вкладкой, складными подразделами. */
  renderSemantics() {
    const wrap = this.bodyEl.createDiv({ cls: "rr-syns" });
    const lemmaSuffix = (l: string | null) => l ? " \u2192 " + l : "";
    const wordCount = (groups: string[][]) => groups.reduce((n: number, g: string[]) => n + g.length, 0);
    let any = false;
    const chipSecs: [string, string, Synonyms | null][] = [
      ["syn", t("tabSynonyms"), this.synonyms],
      ["ant", t("secAntonyms"), this.antonyms],
      ["hyper", t("secHypernyms"), this.hypernyms],
      ["hypo", t("secHyponyms"), this.hyponyms],
      ["meronyms", t("secMeronyms"), this.relations.get("meronyms")],
      ["holonyms", t("secHolonyms"), this.relations.get("holonyms")],
      ["coordinate", t("secCoordinate"), this.relations.get("coordinate_terms")],
      ["rel", t("secRelated"), this.related]
    ];
    for (const [key, name, data] of chipSecs) {
      if (!data || data.groups.length === 0)
        continue;
      any = true;
      this.semSection(wrap, key, name + lemmaSuffix(data.lemma), wordCount(data.groups), (b) => {
        data.groups.forEach((g, i) => {
          const label = data.labels?.[i];
          if (label) b.createDiv({cls: "rr-sense", text: label});
          this.chipGroup(b, g);
        });
      });
    }
    const idi = this.idioms;
    if (idi && idi.items.length > 0) {
      any = true;
      this.semSection(wrap, "idi", t("secIdioms") + lemmaSuffix(idi.lemma), idi.items.length, (b) => {
        this.chipGroup(b, idi.items);
      });
    }
    const ph = this.phrases;
    if (ph && ph.items.length > 0) {
      any = true;
      this.semSection(wrap, "phrases", t("tabPhrases") + lemmaSuffix(ph.lemma), ph.items.length, (b) => {
        const hint = `${t("copyHint")} \xB7 ${insertHint()}${dragHint()}${stashHint()}`;
        for (const it of ph.items) {
          const prow = b.createDiv({ cls: "rr-phrase" });
          const pt = prow.createSpan({ cls: "rr-phrase-text", text: it.phrase });
          pt.title = hint;
          this.attachCopyInsert(pt, it.phrase);
          if (it.gloss)
            prow.createSpan({ cls: "rr-phrase-gloss", text: " \u2014 " + it.gloss });
        }
        b.createDiv({ cls: "rr-def-src", text: t("defSource") });
      });
    }
    const prov = this.proverbs;
    if (prov && prov.items.length > 0) {
      any = true;
      this.semSection(wrap, "prov", t("secProverbs") + lemmaSuffix(prov.lemma), prov.items.length, (b) => {
        const hint = `${t("copyHint")} \xB7 ${insertHint()}${dragHint()}${stashHint()}`;
        for (const it of prov.items) {
          const prow = b.createDiv({ cls: "rr-phrase" });
          const pt = prow.createSpan({ cls: "rr-phrase-text", text: it });
          pt.title = hint;
          this.attachCopyInsert(pt, it);
        }
        b.createDiv({ cls: "rr-def-src", text: t("defSource") });
      });
    }
    const assoc = this.associations;
    if (assoc && assoc.groups.length > 0) {
      any = true;
      this.semSection(wrap, "assoc", t("tabAssoc") + lemmaSuffix(assoc.lemma), wordCount(assoc.groups), (b) => {
        for (const g of assoc.groups)
          this.chipGroup(b, g);
        b.createDiv({ cls: "rr-def-src", text: t("assocSource") });
      });
    }
    // личные словари синонимов — рядом с ассоциациями, а не под «Синонимами»: у больших
    // словарей вроде ASIS ряды скорее ассоциативные (мороз → водка, дубак), и наверху
    // вкладки они отодвигали всё остальное
    for (const d of this.localSyns) {
      any = true;
      this.semSection(wrap, "lsyn:" + d.id, d.name + lemmaSuffix(d.lemma), wordCount(d.groups), (b) => {
        for (const g of d.groups)
          this.chipGroup(b, g);
      });
    }
    const tailSecs: [string, string, Synonyms | null][] = [
      ["homophones", t("secHomophones"), this.homophones],
      ["meta", t("secMetagrams"), this.metagrams],
      ["ana", t("secAnagrams"), this.anagrams]
    ];
    for (const [key, name, data] of tailSecs) {
      if (!data || data.groups.length === 0)
        continue;
      any = true;
      this.semSection(wrap, key, name + lemmaSuffix(data.lemma), wordCount(data.groups), (b) => {
        data.groups.forEach((g, i) => {
          if (!g.length) return;
          if (key === "homophones" && i === 1) b.createDiv({cls:"rr-sense", text:t("byIPA")});
          this.chipGroup(b, g);
        });
      });
    }
    if (!any)
      wrap.createDiv({ cls: "rr-status", text: t("noSynonyms") });
  }
  /** Генератор-пасхалка «фристайл»: категория (сущ/прил/глаг/перс) + сколько слов, тап — ещё. */
  renderGenerator() {
    if (this.plugin.dict.status === "idle") {
      void this.plugin.dict.load().then(() => {
        if (this.tab === "gen")
          this.rollGen();
      });
    }
    const wrap = this.bodyEl.createDiv({ cls: "rr-gen" });
    const controls = wrap.createDiv({ cls: "rr-gen-controls" });
    const cats: [GenCat, string][] = [
      ["n", t("genNoun")],
      ["a", t("genAdj")],
      ["v", t("genVerb")],
      ["char", t("genChar")]
    ];
    for (const [cat, label] of cats) {
      const b = controls.createEl("button", { cls: "rr-gen-cat" + (this.genCats.has(cat) ? " is-active" : ""), text: label });
      b.addEventListener("click", () => {
        if (this.genCats.has(cat)) {
          if (this.genCats.size > 1) {
            this.genCats.delete(cat);
            b.removeClass("is-active");
          }
        } else {
          this.genCats.add(cat);
          b.addClass("is-active");
        }
        this.rollGen();
      });
    }
    const cnt = controls.createEl("button", { cls: "rr-gen-count", text: "\xD7" + this.genCount });
    cnt.title = t("genCountHint");
    cnt.addEventListener("click", () => {
      this.genCount = this.genCount >= 10 ? 1 : this.genCount + 1;
      cnt.setText("\xD7" + this.genCount);
      this.rollGen();
    });
    const tierRow = wrap.createDiv({ cls: "rr-gen-controls rr-gen-tiers" });
    const tierOpts: [number, string][] = [[0, t("lexBase")], [1, t("lexFreq")]];
    for (const [tier, label] of tierOpts) {
      const b = tierRow.createEl("button", { cls: "rr-gen-cat" + (this.genTiers.has(tier) ? " is-active" : ""), text: label });
      b.addEventListener("click", () => {
        if (this.genTiers.has(tier)) {
          if (this.genTiers.size > 1) {
            this.genTiers.delete(tier);
            b.removeClass("is-active");
          }
        } else {
          this.genTiers.add(tier);
          b.addClass("is-active");
        }
        this.rollGen();
      });
    }
    this.genHost = wrap.createDiv({ cls: "rr-gen-display", attr: { tabindex: "0" } });
    this.genHost.addEventListener("click", () => {
      let _a;
      (_a = this.genHost) == null ? void 0 : _a.focus();
      this.rollGen();
    });
    if (this.genWords.length === 0)
      this.genWords = this.drawGen();
    this.paintGen();
  }
  rollGen() {
    this.genWords = this.drawGen();
    this.paintGen();
  }
  /** Достаёт genCount слов из «мешка»: без повторов, пока не выйдут все, затем новое перемешивание. */
  drawGen() {
    const key = [...this.genCats].sort().join(",") + "|" + [...this.genTiers].sort().join(",");
    if (key !== this.genBagKey || this.genBag.length === 0) {
      this.genBagKey = key;
      this.genBag = this.plugin.dict.generatorPool([...this.genCats], [...this.genTiers]);
      this.shuffleInPlace(this.genBag);
      this.genBagPos = 0;
    }
    const bag = this.genBag;
    if (bag.length === 0)
      return [];
    const n = Math.min(this.genCount, bag.length);
    const out = [];
    const seen = /* @__PURE__ */ new Set();
    while (out.length < n) {
      if (this.genBagPos >= bag.length) {
        this.shuffleInPlace(bag);
        this.genBagPos = 0;
      }
      const w = bag[this.genBagPos++];
      if (seen.has(w))
        continue;
      seen.add(w);
      out.push(w);
    }
    return out;
  }
  shuffleInPlace<T>(a: T[]) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
  }
  paintGen() {
    const host = this.genHost;
    if (!host)
      return;
    host.empty();
    if (this.genWords.length === 0) {
      host.createDiv({ cls: "rr-status", text: t("genEmpty") });
      return;
    }
    const list = host.createDiv({ cls: "rr-gen-words" });
    for (const w of this.genWords) {
      const item = list.createDiv({ cls: "rr-gen-item" });
      const wordEl = item.createDiv({ cls: "rr-gen-word", text: w });
      wordEl.title = t("genWordHint");
      wordEl.addEventListener("click", (e: MouseEvent) => {
        e.stopPropagation();
        const open = item.querySelector(".rr-gen-def");
        if (open)
          open.remove();
        this.copyWord(stripStress(w));
      });
      wordEl.addEventListener("contextmenu", (e: MouseEvent) => {
        if (e.button !== 2)
          return;
        e.preventDefault();
        e.stopPropagation();
        void this.toggleGenMeaning(item, w);
      });
    }
    host.createDiv({ cls: "rr-gen-hint", text: t("genTapHint") + " \xB7 " + t("genWordHint") });
  }
  genGlosses(defs: Definitions | null) {
    if (!defs)
      return [];
    const out: string[] = [];
    for (const group of defs.groups) {
      for (const sense of group.senses) {
        if (!sense.gloss)
          continue;
        out.push((group.pos ? group.pos + " \u2014 " : "") + sense.gloss);
        if (out.length >= 3)
          return out;
      }
    }
    return out;
  }
  async toggleGenMeaning(item: HTMLElement, word: string) {
    const open = item.querySelector(".rr-gen-def");
    if (open) {
      open.remove();
      return;
    }
    const box = item.createDiv({ cls: "rr-gen-def", text: t("defsLoading") });
    const dict = this.plugin.dict;
    if (!dict.heavyReady()) {
      if (dict.heavyStatus === "error") {
        box.setText(t("defsFailed"));
        return;
      }
      await dict.loadHeavy();
      if (!item.isShown() || !box.isShown())
        return;
    }
    const key = stripStress(word);
    let glosses = this.genDefs.get(key);
    if (!glosses) {
      glosses = this.genGlosses(await dict.definitionsFor(key));
      this.genDefs.set(key, glosses);
    }
    if (!item.isShown() || !box.isShown())
      return;
    box.empty();
    if (glosses.length === 0) {
      box.setText(t("genDefMissing"));
      return;
    }
    for (const gloss of glosses)
      box.createDiv({ cls: "rr-gen-gloss", text: gloss });
  }
};

export { RhymesView, STARTUP_KEYS, VIEW_TYPE_RHYMES, renderShardList, shardTitle };
