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
  return words[words.length - 1].replace(/\u0301/g, "");
}

// -1 — без ударения, null — неизвестное слово, требующее выбора гласной.
export interface Part { word: string; stress: number | null }

function readPart(dict: Dict, raw: string, user?: (word: string) => number | undefined): Part {
  const marked = raw.indexOf("\u0301") - 1;
  const word = dict.normalizeYo(raw.replace(/\u0301/g, ""));
  const s = marked >= 0 ? marked : user?.(word);
  if (s != null && VOWELS.includes(word[s])) return { word, stress: s };
  if (UNSTRESSED.has(word) || !countSyllables(word)) return { word, stress: -1 };
  const stress = word.includes("ё") ? word.indexOf("ё") : countSyllables(word) === 1
    ? word.search(/[аеёиоуыэюя]/) : dict.lookup(word)?.[0]?.s ?? null;
  return { word, stress };
}

export function readPhrase(dict: Dict, query: string, user: (word: string) => number | undefined) {
  return query.split(" ").map(w => readPart(dict, w, user));
}

interface Sound {
  vowels: string; // прописные — ударные
  phones: string; // у фразы — от первой гласной, без пробелов
}

function sound({ word, stress }: Part): Sound {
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
    if (stress < 0 && (v === "о" || v === "э")) v = v === "о" ? "а" : "и";
    phones += v;
    if (v === "ы") v = "и";
    if (v === "ъ") v = "а";
    vowels += strong ? v.toUpperCase() : v;
  }
  return { vowels, phones };
}

function combine(parts: Sound[]): Sound {
  const phones = parts.map(p => p.phones).join("").replace(/^[^аэоуыиъ]+/, "");
  return { vowels: parts.map(p => p.vowels).join(""), phones };
}

function bucket(vowels: string) {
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
        await new Promise(resolve => setTimeout(resolve, 0));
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
function rhythm(a: string, b: string) {
  const n = Math.min(a.length, b.length);
  const gap = Math.abs(a.length - b.length);
  if (gap > 1 || (gap && /[АЭОУИ]/.test((a.length > b.length ? a : b)[0]))) return 0;
  let cost = gap * 0.65;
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

function ending(s: Sound) {
  // Один гласный звук на слог. Отсчитываем клаузулу от конца транскрипции.
  let left = Number(bucket(s.vowels).slice(1));
  for (let i = s.phones.length - 1; i >= 0; i--)
    if ("аэоуыиъ".includes(s.phones[i]) && --left === 0) return encodeKey(s.phones.slice(i));
  return new Uint8Array();
}

export function findPhrases(index: PhraseIndex, parts: Part[]) {
  const query = combine(parts.map(sound));
  const codes = encodeKey(query.phones);
  const end = ending(query);
  const last = parts[parts.length - 1].word;
  const hits: { text: string; label: string; score: number }[] = [];
  for (const entry of index.get(bucket(query.vowels)) ?? []) {
    if (entry.text.endsWith(" " + last)) continue;
    const meter = rhythm(query.vowels, entry.vowels);
    if (meter < 0.68) continue;
    const similarity = tailSimilarity(codes, encodeKey(entry.phones));
    const repeat = parts.length > 1 && entry.text.startsWith(parts[0].word + " ") && parts[0].stress >= 0;
    const score = meter * 0.52 + similarity * 0.30 + tailSimilarity(end, ending(entry)) * 0.18 - (repeat ? 0.09 : 0);
    if (score >= 0.69 && similarity >= 0.34)
      hits.push({ text: entry.text, label: entry.label, score });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits;
}

export type PhraseScore = {
  score: number;
  meter: number;
  similarity: number;
  ok: boolean;
  reason: "ok" | "stress" | "ending" | "meter" | "sound";
};

/** Та же сверка, что у словарных фраз, но для пары, собранной вручную. */
export function scorePhrase(query: Part[], candidate: Part[]): PhraseScore {
  const fail = (reason: PhraseScore["reason"]): PhraseScore =>
    ({ score: 0, meter: 0, similarity: 0, ok: false, reason });
  if (query.some(p => p.stress === null) || candidate.some(p => p.stress === null))
    return fail("stress");
  const q = combine(query.map(sound));
  const c = combine(candidate.map(sound));
  const qKey = bucket(q.vowels), cKey = bucket(c.vowels);
  if (!qKey || qKey !== cKey) return fail("ending");
  const meter = rhythm(q.vowels, c.vowels);
  const similarity = tailSimilarity(encodeKey(q.phones), encodeKey(c.phones));
  const score = meter * 0.52 + similarity * 0.30 + tailSimilarity(ending(q), ending(c)) * 0.18;
  if (meter < 0.68) return { score, meter, similarity, ok: false, reason: "meter" };
  if (score < 0.69 || similarity < 0.34) return { score, meter, similarity, ok: false, reason: "sound" };
  return { score, meter, similarity, ok: true, reason: "ok" };
}
