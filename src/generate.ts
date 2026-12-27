import type { RhymeDict, TextIndex } from "./dict";
import { bucket, combine, compare, ending, nextTurn, sound, type Part, type PhraseHit, type PhraseIndex, type Sound } from "./multi";
import { UNSTRESSED, VOWELS, consonantSkeleton, encodeKey, looksSameRoot, markStress, tailSimilarity } from "./phonetics";

type Dict = InstanceType<typeof RhymeDict>;
export interface Generated { pairs: PhraseHit[]; singles: PhraseHit[] }

// Частотные разряды словаря: 6+, 5, 4, 3, 1–2 и 0 (нет частоты).
export const lexCat = (f: number) => f >= 6 ? 0 : f >= 5 ? 1 : f >= 4 ? 2 : f >= 3 ? 3 : f >= 1 ? 4 : 5;

// Сохраняем только номера строк, без второй копии словаря и его транскрипций.
// Перечитывание words создаёт новый TextIndex и автоматически сбрасывает кэш.
type Rows = Map<number, Uint32Array[]>;
const indices = new WeakMap<TextIndex, Promise<Rows>>();
const MAX_PAIRS = 40, MAX_SINGLES = 80;
const plain = (w: string) => w.replace(/ё/g, "е");
const strong: Record<string, string> = { а:"А", я:"А", е:"Э", э:"Э", и:"И", ы:"И", о:"О", ё:"О", у:"У", ю:"У" };
const prefix = new Set(("я ты мы вы он она они мне нам им тебе вам как словно будто не вдруг опять вновь почти едва надо пора нужно можно " +
  "хочу хотел могу буду дай где зачем чтобы без из от до для у за на по про под перед нет после вместо кроме мимо ради " +
  "пять шесть семь восемь девять десять сто двести триста тысяча").split(" "));

async function buildRows({ text, offsets }: TextIndex) {
  const bySize = new Map<number, number[][]>();
  let start = performance.now();
  for (let i = 0; i < offsets.length; i++) {
    if (i % 4096 === 0 && performance.now() - start >= 9) {
      await nextTurn();
      start = performance.now();
    }
    const from = offsets[i], tab = text.indexOf("\t", from);
    if (tab <= from || tab >= offsets[i + 1]) continue;
    // Первый разбор words.txt: <ударение base36>,<частота>,<часть речи>.
    const pos = text[tab + 5], f = text.charCodeAt(tab + 3) - 48;
    if (f < 0 || f > 8 || !"navdx".includes(pos)) continue;
    if (pos === "x" && !prefix.has(text.slice(from, tab))) continue;
    let n = 0;
    for (let j = from; j < tab; j++) if (VOWELS.includes(text[j])) n++;
    if (!n) continue;
    if (!bySize.has(n)) bySize.set(n, Array.from({ length: 6 }, (): number[] => []));
    bySize.get(n)[lexCat(f)].push(i);
  }
  const result: Rows = new Map();
  for (const [size, tiers] of bySize) result.set(size, tiers.map(t => Uint32Array.from(t)));
  return result;
}

interface Word extends Part {
  f: number;
  p: string;
  spoken: Sound;
  lemma: string;
  gender: number;
  quality: number;
  related: Set<string>;
  tail: number;
}
interface Rough { word: string; stress: number; p: string; f: number; rank: number }
interface Segment { vowels: string; phones: string; cons: string; right: boolean; anchor: number }
const byRank = (a: {rank:number}, b: {rank:number}) => b.rank - a.rank;

// Дешёвая оценка для предварительного отбора. Подробное выравнивание
// звуков требуется лишь для короткого списка, даже при лексике 6/6.
function rough(word: string, stress: number, target: Segment, f: number) {
  let cost = 0, j = 0;
  for (let i = 0; i < word.length; i++) {
    const v = strong[word[i]];
    if (!v) continue;
    const wanted = target.vowels[j++];
    if (i === stress) {
      if (target.right && j - 1 !== target.anchor) return -1;
      if (v === wanted) continue;
      if (wanted === wanted.toUpperCase()) return -1;
      cost += wanted.toUpperCase() === v ? 0.18 : 1.4;
    } else {
      const reduced = "иыэея".includes(word[i]) ? "и" : v === "У" ? "у" : "а";
      if (wanted !== reduced) cost += wanted.toLowerCase() === reduced ? 0.4 : 0.9;
    }
  }
  const c = consonantSkeleton(word.slice(word.search(/[аеиоуыэюяё]/)));
  let same = 0;
  for (let i = 1; i <= Math.min(c.length, target.cons.length); i++)
    if (c[c.length - i] === target.cons[target.cons.length - i]) same++;
  return 2 - cost / j + (same - 0.28 * Math.abs(c.length - target.cons.length)) / (target.cons.length + 1) + f * 0.048;
}

async function shortlist(dict: Dict, rows: Rows, target: Segment, level: number, excluded: Set<string>,
  end: Uint8Array, current: () => boolean) {
  const tiers = rows.get(target.vowels.length);
  if (!tiers) return [];
  const { text, offsets } = dict.words;
  const groups = new Map<string, Rough[]>();
  const longTail = target.right && target.vowels.length - target.anchor >= 3;
  const limit = longTail ? 520 : target.right ? 210 : 130;
  const vowel = bucket(target.vowels)[0];
  let start = performance.now();
  for (const tier of tiers.slice(0, level)) {
    for (let j = 0; j < tier.length; j++) {
      if (j % 1024 === 0 && performance.now() - start > 9) {
        await nextTurn();
        if (!current()) return [];
        start = performance.now();
      }
      const off = offsets[tier[j]], tab = text.indexOf("\t", off);
      const p = text[tab + 5];
      if (target.right && p === "x") continue;
      const s = parseInt(text[tab + 1],36), f = +text[tab + 3];
      const letter = text[off+s];
      if (target.right && strong[letter] !== vowel && !(letter === "е" && vowel === "О")) continue;
      const word = dict.spokenYo(text.slice(off,tab), s, p);
      if (word.length < 2 && word !== "я" && word !== "у" || excluded.has(plain(word))) continue;
      if (!/^[а-яё]+$/.test(word) || !VOWELS.includes(word[s])) continue;
      const fixed = prefix.has(word);
      if (target.right && (UNSTRESSED.has(word) || strong[word[s]] !== vowel)) continue;
      const stress = UNSTRESSED.has(word) ? -1 : s;
      const rank = rough(word, stress, target, f);
      if (rank < 0) continue;
      const key = !target.right && fixed ? "prefix" : p;
      if (!groups.has(key)) groups.set(key, []);
      const group = groups.get(key);
      group.push({word,stress,p,f,rank});
      if (group.length >= limit * 3) group.sort(byRank).length = limit;
    }
  }
  const result: Word[] = [], seen = new Set<string>();
  const codes = encodeKey(target.phones);
  for (const [key, group] of groups) {
    const ranked = [];
    for (const e of group.sort(byRank).slice(0,limit)) {
      if (seen.has(e.word)) continue;
      seen.add(e.word);
      const spoken = sound(e);
      if (target.right && bucket(spoken.vowels) !== bucket(target.vowels)) continue;
      const phones = spoken.phones.replace(/^[^аэоуыиъ]+/,"");
      const tail = target.right ? tailSimilarity(end,ending(spoken)) : 0;
      const similarity = tailSimilarity(codes,encodeKey(phones));
      const rank = similarity + tail * (longTail ? 2.2 : 0.72) + e.rank * 0.16;
      ranked.push({ ...e, spoken, tail, rank });
    }
    const cap = key === "prefix" ? limit : target.right ? 75 : 38;
    for (const e of ranked.sort(byRank).slice(0,cap)) {
      const lemma = dict.lemmasOf(e.word)[0] ?? e.word;
      if (excluded.has(plain(lemma))) continue;
      // У омонимов вроде «день» встречается единственная глагольная
      // запись, хотя грамматический словарь знает и существительное.
      if (e.p === "v" && dict.valueAt(dict.grammar,e.word).startsWith("n")) continue;
      const gender = e.p === "n" ? (dict.grammarOf({ word:e.word, s:e.stress, p:e.p })[0] ?? 0) & 15 : 0;
      const related = new Set<string>();
      if (!target.right && key !== "prefix")
        for (const group of dict.associationsFor(e.word)?.groups ?? []) for (const w of group) related.add(w);
      // Частоты в исходной базе иногда завышены у редких имён и жаргона.
      // Наличие в нескольких независимых слоях — мягкий признак обычного слова.
      const quality = (dict.valueAt(dict.assoc,lemma) ? 3 : 0)
        + (dict.valueAt(dict.sentiment,lemma) ? 2 : 0)
        + (dict.valueAt(dict.phrasesIdx,lemma) ? 2 : 0)
        + (dict.valueAt(dict.syns,lemma) ? 1 : 0)
        + (dict.valueAt(dict.translationsRuEn,lemma) ? 1 : 0);
      result.push({...e, lemma, gender, related, quality});
    }
    if (performance.now() - start > 9) {
      await nextTurn();
      if (!current()) return [];
      start = performance.now();
    }
  }
  return result;
}

// Допускаем только формы, которые можно проверить по словарю и окончанию.
// Это фильтр правдоподобия, а не синтаксический разбор предложения.
function agreement(a: Word, b: Word): number {
  const x = a.word, y = b.word;
  if (a.lemma === b.lemma) return 0;
  if (b.p === "v") {
    const inf = /(?:ть|ти|чь)(?:ся|сь)?$/.test(y);
    if (x === "не") return 1;
    if (inf && /^(?:мне|нам|им|тебе|вам|где|как|зачем|пора|надо|нужно|можно|хочу|могу|хотел|буду|дай|чтобы)$/.test(x)) return 1;
    if (inf) return 0;
    if (a.p === "d" && !/^по.*(?:ее|же|ше)$/.test(x) && !/^(?:очень|слишком|надо|нужно|можно|пора|как|уже|мимо)$/.test(x)) return 1.2;
    const verb = y.replace(/с[яь]$/, "");
    if (/^(?:я|ты|он|она|мы|вы|они)$/.test(x)) {
      if (/л[аи]?$/.test(verb)) {
        if (x === "он") return verb.endsWith("л") ? 1 : 0;
        if (x === "она") return verb.endsWith("ла") ? 1 : 0;
        return /^(?:я|ты)$/.test(x) !== verb.endsWith("ли") ? 1 : 0;
      }
      const suffix: Record<string, RegExp> = { я:/[ую]$/, ты:/шь$/, он:/[еёи]т$/, она:/[еёи]т$/, мы:/[еёи]м$/, вы:/[еёи]те$/, они:/[уюая]т$/ };
      return suffix[x].test(verb) ? 1 : 0;
    }
    return 0;
  }
  if (b.p !== "n" || y.length < 2 || /^(?:сша|ссср|рф|сми|оон|вуз|мвд)$/.test(y)) return 0;
  const base = y === b.lemma, gender = b.gender;
  if (a.p === "a" && base) {
    if (gender === 1 && a.lemma === x && (/(?:ый|ий)$/.test(x) || x.endsWith("ой") && a.stress === x.length - 2) ||
        gender === 2 && /(?:ая|яя)$/.test(x) ||
        gender === 4 && /(?:ое|ее)$/.test(x)) return 2;
    return 0;
  }
  if (/^(?:как|словно|будто)$/.test(x) && base) return 1.35;
  const plural = !base && (/(?:ов|ев|ей)$/.test(y) && !(gender === 2 && /[ая]$/.test(b.lemma)) ||
    /[аяо]$/.test(b.lemma) && b.lemma.slice(0,-1) === y || y === "лет");
  if (/^(?:пять|шесть|семь|восемь|девять|десять|сто|двести|триста|тысяча)$/.test(x))
    return plural ? 2.5 : 0;
  const gen = plural || !base && (gender === 2 ? /[ыи]$/.test(y) : /[ая]$/.test(y));
  if (/^(?:без|из|от|до|для|нет|у|после|вместо|кроме|мимо|ради)$/.test(x)) return gen ? 1 : 0;
  if (a.p === "n" && a.gender && a.lemma === x && x.length >= 3 && gen && y !== "лет" && a.related.has(y)) return 1;
  const acc = base && gender === 1 && !/[ая]$/.test(y) || !base && gender === 2 && /[ую]$/.test(y);
  if (/^(?:на|за|про|под)$/.test(x) && acc) return 0.9;
  if (x === "на" && !base && /(?:е|ах|ях)$/.test(y)) return 1;
  if (/^(?:под|за|перед)$/.test(x) && !base && /(?:ом|ем|ём|ой|ами|ями)$/.test(y)) return 1;
  if (x === "по" && !base && /(?:ам|ям|у|ю)$/.test(y)) return 1;
  return 0;
}

interface Choice { left?: Word; right: Word; rank: number }
function select(choices: Choice[], known: Set<string>): PhraseHit[] {
  const hits: PhraseHit[] = [], used = new Set<string>(), starts = new Set<string>();
  for (const { left, right, rank } of choices.sort(byRank)) {
    if (used.has(right.lemma) || left && starts.has(left.lemma)) continue;
    const words = left ? [left,right] : [right];
    const text = words.map(e=>e.word).join(" ");
    if (known.has(plain(text))) continue;
    const label = words.map(e=>markStress(e.word,e.stress)).join(" ");
    hits.push({text,label,score:rank});
    used.add(right.lemma);
    if (left) starts.add(left.lemma);
    if (hits.length >= (left ? MAX_PAIRS : MAX_SINGLES)) break;
  }
  return hits;
}

/** Разрезы ставим между слогами, независимо от исходных границ слов.
 * Сначала оцениваем части, затем стык и всю фразу тем же методом, что в конструкторе. */
export async function generateRhymes(dict: Dict, phrases: PhraseIndex, parts: Part[], level: number,
  current: () => boolean = () => true): Promise<Generated> {
  const empty: Generated = { pairs: [], singles: [] };
  if (!current() || !dict.words || parts.some(p=>p.stress === null)) return empty;
  const q = combine(parts.map(sound)), key = bucket(q.vowels);
  if (!key || q.vowels.length < 2) return empty;
  const n = q.vowels.length, stressed = n - Number(key.slice(1)), end = ending(q);
  const offsets: number[] = [];
  for (let i=0; i<q.phones.length; i++) if ("аэоуыиъ".includes(q.phones[i])) offsets.push(i);
  const excluded = new Set<string>();
  for (const {word} of parts) {
    excluded.add(plain(word));
    for (const lemma of dict.lemmasOf(word)) excluded.add(plain(lemma));
  }
  const known = new Set((phrases.get(key) ?? []).map(e=>plain(e.text)));
  const index = dict.words;
  if (!indices.has(index)) indices.set(index,buildRows(index));
  const rows = await indices.get(index);
  if (!current()) return empty;
  const pairs: Choice[] = [], singles: Choice[] = [];
  const segment = (vowels: string, phones: string, right: boolean) =>
    shortlist(dict, rows, { vowels, phones, right, anchor: vowels.length - Number(key.slice(1)), cons:consonantSkeleton(phones) }, level, excluded, end, current);
  if (parts.length > 1) {
    // Одиночное слово может начинаться на безударный слог раньше или позже.
    for (const delta of [0,-1,1]) {
      if (stressed + delta < 0 || !rows.has(n + delta)) continue;
      const vowels = delta < 0 ? q.vowels.slice(1) : delta > 0 ? "а"+q.vowels : q.vowels;
      const phones = delta < 0 ? q.phones.slice(offsets[1]) : delta > 0 ? "а"+q.phones : q.phones;
      const list = await segment(vowels,phones,true);
      if (!current()) return empty;
      for (const right of list) {
        const r = compare(q,combine([right.spoken]),end);
        if (!r.ok) continue;
        // Несколько совпавших слогов от ударения надёжнее, чем одно окончание.
        const long = n - stressed >= 3;
        const rank = (long ? 0.3*r.score + 0.1*r.similarity + 0.6*right.tail
          : 0.45*r.score + 0.26*r.similarity + 0.29*right.tail - Math.abs(delta)*0.024)
          + 0.009*(right.f + right.quality);
        singles.push({right,rank});
      }
    }
  }
  let start = performance.now();
  // При ударении в самом начале длинного слова возможен только
  // безударный затакт. Проверяем его тем же сравнением ритма.
  for (let cut = stressed === 0 && n >= 3 ? 0 : 1; cut <= stressed; cut++) {
    if (!rows.has(cut || 1) || !rows.has(n-cut)) continue;
    const rightSide = await segment(q.vowels.slice(cut), q.phones.slice(offsets[cut]), true);
    if (!current()) return empty;
    if (!rightSide.length) continue;
    const leftSide = cut ? await segment(q.vowels.slice(0,cut), q.phones.slice(0,offsets[cut]), false)
      : (await segment("а","а",false)).filter(e => e.stress < 0);
    if (!current()) return empty;
    for (const left of leftSide) {
      if (performance.now()-start>9) {
        await nextTurn();
        if (!current()) return empty;
        start = performance.now();
      }
      for (const right of rightSide) {
        if (right.tail < 0.48) continue;
        const fit = agreement(left,right);
        if (!fit || looksSameRoot(left.word,right.word)) continue;
        const r = compare(q,combine([left.spoken,right.spoken]),end);
        if (!r.ok) continue;
        const linked = left.related.has(right.word) || left.related.has(right.lemma);
        const rank = 0.4*r.score + 0.36*r.similarity + 0.24*right.tail + 0.007*(left.f+right.f)
          + 0.06*fit + (linked ? 0.12 : 0) + 0.009*(left.quality+right.quality);
        pairs.push({left,right,rank});
      }
    }
  }
  return {pairs:select(pairs,known), singles:select(singles,known)};
}
