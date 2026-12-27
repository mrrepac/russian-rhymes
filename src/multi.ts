import { UNSTRESSED, VOWELS, countSyllables, encodeKey, markStress, tailSimilarity, transcribe } from "./phonetics";
import type { RhymeDict } from "./dict";

type Dict = InstanceType<typeof RhymeDict>;

/** Выделение или строка поиска. Для целой строфы берём последнюю непустую строку. */
export function parseQuery(raw: string, phrase = true) {
  const line = raw.trim().split(/\r?\n/).pop().toLowerCase().replace(/[’‘]/g, "'");
  const words = line.match(/[a-z]+(?:['-][a-z]+)*|[а-яё]\u0301?(?:-?[а-яё]\u0301?)*/g);
  if (!words) return null;
  if (phrase && words.length > 1 && words.every(w => /^[а-яё]/.test(w)))
    return words.join(" ");
  const last = words[words.length - 1];
  return phrase ? last : last.replace(/\u0301/g, "");
}

// -1 — без ударения, null — неизвестное слово, требующее выбора гласной.
export interface Part { word: string; stress: number | null }

function readPart(dict: Dict, raw: string, user?: (word: string) => number | undefined): Part {
  const marked = raw.indexOf("\u0301") - 1;
  const plain = raw.replace(/\u0301/g, "");
  const saved = user?.(plain);
  const word = marked >= 0 || saved != null ? plain : dict.normalizeYo(plain);
  const s = marked >= 0 ? marked : saved ?? user?.(word);
  if (s != null && VOWELS.includes(word[s])) return { word, stress: s };
  if (UNSTRESSED.has(word) || !countSyllables(word)) return { word, stress: -1 };
  const stress = word.includes("ё") ? word.indexOf("ё") : countSyllables(word) === 1
    ? word.search(/[аеёиоуыэюя]/) : dict.lookup(word)?.[0]?.s ?? null;
  return { word, stress };
}

export function readPhrase(dict: Dict, query: string, user?: (word: string) => number | undefined) {
  const raw = query.split(" ");
  const parts = raw.map(w => readPart(dict, w, user));
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (raw[i].includes("\u0301") || user?.(p.word) != null) continue;
    // Узкие подсказки контекста. Явное и личное ударения всегда имеют приоритет.
    if (p.word === "сорок" && /^(?:минут|секунд|часов|дней|ночей|лет|раз|рублей|шагов|метров|тысяч|человек|градусов|километров|недель|месяцев)$/.test(parts[i + 1]?.word))
      p.stress = 1;
    if (p.word === "глаза" && /^(?:в|мои|твои|свои|наши|ваши|открой|закрой|.*(?:ые|ие))$/.test(parts[i - 1]?.word))
      p.stress = 4;
  }
  return parts;
}

export interface Sound {
  vowels: string; // прописные — ударные
  phones: string; // у фразы — от первой гласной, без пробелов
}

export function sound({ word, stress }: Part): Sound {
  const { toks, st } = transcribe(word, stress);
  let vowels = "", phones = "";
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (!t.v) {
      phones += t.b + (t.s ? "'" : "");
      continue;
    }
    const strong = i === st && stress >= 0;
    let v = t.b;
    if (stress < 0 && (v === "о" || v === "э")) v = v === "о" && !toks[i - 1]?.s ? "а" : "и";
    // При снятии ударения с конечной ё после й допускаем редукцию до и.
    if (stress < 0 && word.endsWith("ё") && i === toks.length - 1 && toks[i - 1]?.b === "й") v = "и";
    phones += v;
    if (v === "ы") v = "и";
    if (v === "ъ") v = "а";
    vowels += strong ? v.toUpperCase() : v;
  }
  return { vowels, phones };
}

export function nextTurn(): Promise<void> {
  // В фоне Chromium ограничивает частоту таймеров. Длинный проход по словарю
  // разбиваем на задачи, давая обработать ввод между ними.
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  return scheduler?.yield?.() ?? new Promise(resolve => setTimeout(resolve, 0));
}

export function combine(parts: Sound[]): Sound {
  const phones = parts.map(p => p.phones).join("").replace(/^[^аэоуыиъ]+/, "");
  return { vowels: parts.map(p => p.vowels).join(""), phones };
}

export function bucket(vowels: string) {
  const i = vowels.search(/[АЭОУИ][^АЭОУИ]*$/);
  return i < 0 ? "" : vowels[i] + (vowels.length - i);
}

interface Entry extends Sound { text: string; label: string }
export type PhraseIndex = Map<string, Entry[]>;

/** Индекс строится только при первом обращении. Словари повторяют фразу у разных
 * заголовков. Один раз разбираем каждую фразу и каждую словоформу. */
export async function indexPhrases(dict: Dict): Promise<PhraseIndex> {
  const index: PhraseIndex = new Map();
  const seen = new Set<string>();
  const words = new Map<string, (Sound & { part: Part })>();
  let start = performance.now();
  for (const source of [dict.phrasesIdx, dict.idioms]) {
    if (!source) continue;
    const { text, offsets } = source;
    for (let i = 0; i < offsets.length; i++) {
      if (i % 128 === 0 && performance.now() - start > 10) {
        await nextTurn();
        start = performance.now();
      }
      const line = text.slice(offsets[i], offsets[i + 1]).trim();
      for (const item of line.slice(line.indexOf("\t") + 1).split("|")) {
        const phrase = item.split("~", 1)[0].toLowerCase().trim();
        if (seen.has(phrase) || !/^[а-яё]+(?:-[а-яё]+)*(?: [а-яё]+(?:-[а-яё]+)*){1,3}$/.test(phrase)) continue;
        seen.add(phrase);
        const parts = phrase.split(" ").map(w => {
          let data = words.get(w);
          if (!data) {
            const part = readPart(dict, w);
            data = { part, ...sound(part) };
            words.set(w, data);
          }
          return data;
        });
        if (parts.some(p => p.part.word === "сорок" || p.part.word === "глаза")) {
          readPhrase(dict, phrase).forEach((part, j) => {
            if (part.stress !== parts[j].part.stress) parts[j] = { part, ...sound(part) };
          });
        }
        if (parts.some(p => p.part.stress === null || (!p.vowels && !UNSTRESSED.has(p.part.word)))) continue;
        const pattern = combine(parts);
        const key = bucket(pattern.vowels);
        if (!key || pattern.vowels.length < 2) continue;
        const normalized = parts.map(p => p.part.word).join(" ");
        if (normalized !== phrase && seen.has(normalized)) continue;
        seen.add(normalized);
        const label = parts.map(({ part: p }) => markStress(p.word, p.stress)).join(" ");
        if (!index.has(key)) index.set(key, []);
        index.get(key).push({ ...pattern, text: normalized, label });
      }
    }
  }
  return index;
}

/** Сравниваем слоги справа налево. Последняя ударная и длина заударной части
 * уже совпали в индексе. За лишний безударный затакт снижаем оценку. */
function rhythm(a: string, b: string, loose: boolean) {
  const n = Math.min(a.length, b.length);
  const gap = Math.abs(a.length - b.length);
  const pickup = (a.length > b.length ? a : b).slice(0, gap);
  if (gap > (loose ? 2 : 1) || /[АЭОУИ]/.test(pickup)) return 0;
  // На короткой рифме совпадения одного-двух слогов недостаточно для слабого затакта.
  let cost = gap * (n < 3 ? 0.65 : 0.15);
  for (let i = 1; i <= n; i++) {
    const x = a[a.length - i], y = b[b.length - i];
    if (x === y) continue;
    const sx = x === x.toUpperCase(), sy = y === y.toUpperCase();
    if (sx && sy) return 0;
    if (sx !== sy) cost += 0.55;
    if (x.toLowerCase() !== y.toLowerCase()) cost += sx || sy ? 1.2 : 0.8;
  }
  return 1 - cost / n;
}

export function ending(s: Sound) {
  // Один гласный звук на слог. Отсчитываем клаузулу от конца транскрипции.
  let left = Number(bucket(s.vowels).slice(1));
  for (let i = s.phones.length - 1; i >= 0; i--)
    if ("аэоуыиъ".includes(s.phones[i]) && --left === 0) return encodeKey(s.phones.slice(i));
  return new Uint8Array();
}

export type PhraseScore = {
  score: number;
  meter: number;
  similarity: number;
  ok: boolean;
  reason: "ok" | "stress" | "ending" | "meter" | "sound";
};

const fail = (reason: PhraseScore["reason"]): PhraseScore =>
  ({ score: 0, meter: 0, similarity: 0, ok: false, reason });

// tailSimilarity выравнивает первые гласные и запрещает выпадение слога.
// Убираем безударный затакт ДО сравнения звуков, сохраняя штраф в ритме.
function fromSyllable(s: Sound, skip: number) {
  if (!skip) return s.phones;
  for (let i = 0; i < s.phones.length; i++)
    if ("аэоуыиъ".includes(s.phones[i]) && skip-- === 0) return s.phones.slice(i);
  return "";
}

export function compare(q: Sound, c: Sound, end: Uint8Array, penalty = 0, loose = false): PhraseScore {
  const meter = rhythm(q.vowels, c.vowels, loose);
  if (meter < (loose ? 0.48 : 0.68)) return { ...fail("meter"), meter };
  const gap = q.vowels.length - c.vowels.length;
  const a = fromSyllable(q, Math.max(0, gap));
  const b = fromSyllable(c, Math.max(0, -gap));
  let similarity = tailSimilarity(encodeKey(a), encodeKey(b));
  const tail = tailSimilarity(end, ending(c));
  // При длинной совпадающей клаузуле допускаем разные безударные начала.
  // На одном последнем слоге так сравнивать нельзя.
  if (gap && tail >= 0.78 && Number(bucket(q.vowels).slice(1)) >= 3)
    similarity = Math.max(similarity, tail * 0.8);
  const score = meter * 0.52 + similarity * 0.30 + tail * 0.18 - penalty;
  // В запасной выдаче допускаем свободнее ритм, но требуем ясного
  // сходства звуков. Последнее ударение и клаузула всё ещё совпадают.
  const ok = loose ? score >= 0.61 && similarity >= 0.42 : score >= 0.69 && similarity >= 0.34;
  return { score, meter, similarity, ok, reason: ok ? "ok" : "sound" };
}

// Подготовку запроса выполняем один раз на весь правый столбец.
export function phraseScorer(query: Part[]) {
  const q = combine(query.map(sound));
  const key = bucket(q.vowels), end = ending(q);
  const missing = query.some(p => p.stress === null);
  return (candidate: Part[]): PhraseScore => {
    if (missing || candidate.some(p => p.stress === null)) return fail("stress");
    const c = combine(candidate.map(sound));
    if (!key || key !== bucket(c.vowels)) return fail("ending");
    return compare(q, c, end);
  };
}

export function scorePhrase(query: Part[], candidate: Part[]) {
  return phraseScorer(query)(candidate);
}

export type PhraseHit = { text: string; label: string; score: number };

export function findPhrases(index: PhraseIndex, parts: Part[], loose = false): PhraseHit[] {
  if (!parts.length || parts.some(p => p.stress === null)) return [];
  const query = combine(parts.map(sound));
  const end = ending(query);
  const last = parts[parts.length - 1].word;
  const hits: PhraseHit[] = [];
  for (const entry of index.get(bucket(query.vowels)) ?? []) {
    if (entry.text.endsWith(" " + last)) continue;
    const repeat = parts.length > 1 && parts[0].stress >= 0 && entry.text.startsWith(parts[0].word + " ");
    const result = compare(query, entry, end, repeat ? 0.09 : 0, loose);
    if (result.ok) hits.push({ text: entry.text, label: entry.label, score: result.score });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits;
}

// Сохраняем приоритет совпадений всей фразы. Один вариант встречается
// только в одной группе. Скрытая лексика относится строго к полному запросу.
export function alternatives(index: PhraseIndex, parts: Part[], hidden: PhraseHit[], allowed: (text: string) => boolean) {
  const seen = new Set([parts.map(p => p.word).join(" "), ...hidden.map(h => h.text)]);
  const visible = (hit: PhraseHit) => {
    if (seen.has(hit.text) || !allowed(hit.text)) return false;
    seen.add(hit.text);
    return true;
  };
  const loose = findPhrases(index, parts, true).filter(visible);
  const tail = parts.length > 2 ? findPhrases(index, parts.slice(-2)).filter(visible) : [];
  return { tail, loose, hidden };
}
