import type { Definitions, FormRow, Forms, Synonyms } from "./dict";
import { t } from "./i18n";

export interface WikiSense {
  gloss: string;
  synonyms?: string[];
  antonyms?: string[];
  hypernyms?: string[];
  hyponyms?: string[];
}
export interface Article {
  s: number;
  senses: WikiSense[];
  related?: string[];
  forms?: FormRow[];
  etymology?: string;
}
export interface Reading {
  articles: Article[];
  lemma: string | null;
}

export function selectReading(reading: Reading, stress: number | null) {
  const { articles, lemma } = reading;
  const selected = !lemma && stress !== null ? articles.filter(a => a.s === stress) : [];
  const scoped = selected.length > 0 && articles.some(a => a.s >= 0 && a.s !== stress);
  const active = scoped ? selected : articles;
  const senses = active.reduce<WikiSense[]>((all, a) => all.concat(a.senses), []);
  const byGloss = new Map(senses.map(s => [s.gloss, s]));

  function links(key: "synonyms" | "antonyms" | "hypernyms" | "hyponyms", fallback: Synonyms | null) {
    if (!scoped && (key !== "synonyms" || !articles.length)) return fallback;
    const groups: string[][] = [], labels: string[] = [];
    for (const sense of senses) {
      const group = sense[key];
      if (!group?.length) continue;
      groups.push(group);
      labels.push(sense.gloss);
    }
    // Тезаурус не указывает ударение. Не смешиваем его с конкретным омографом.
    if (!scoped && fallback) {
      const used = new Set<string>();
      for (const group of groups) for (const w of group) used.add(w);
      for (const group of fallback.groups) {
        const extra = group.filter(w => !used.has(w));
        if (!extra.length) continue;
        for (const w of extra) used.add(w);
        groups.push(extra);
        labels.push(t("unspecifiedSense"));
      }
    }
    return groups.length ? { lemma, groups, labels } : null;
  }

  function definitions(source: Definitions | null) {
    if (!source || !articles.length || (lemma && lemma !== source.lemma)) return source;
    const groups = source.groups.map(group => {
      if (!group.wiki) return group;
      const entries = group.senses.filter(s => !scoped || byGloss.has(s.gloss));
      return { ...group, senses: entries.map(s => ({...s, synonyms: byGloss.get(s.gloss)?.synonyms})) };
    }).filter(group => group.senses.length);
    const wiki = groups.filter(g => g.wiki);
    if (scoped && !wiki.length && source.wiki?.length) return source;
    return { ...source, groups, wiki, etymology: scoped ? selected.find(a => a.etymology)?.etymology : source.etymology };
  }

  function related(fallback: Synonyms | null) {
    if (!scoped) return fallback;
    const words = new Set<string>();
    for (const a of active) for (const word of a.related || []) words.add(word);
    return words.size ? { lemma, groups: [[...words]] } : null;
  }
  function forms(fallback: Forms | null): Forms | null {
    if (!scoped || !articles.some(a => a.forms)) return fallback;
    const rows = selected.find(a => a.forms?.length)?.forms;
    return rows ? { lemma: null, rows } : null;
  }
  return { definitions, links, related, forms };
}

// Разряды grammar.txt.gz в порядке tools/build-wiki.mjs. Внутри каждого
// признака можно выбрать одно значение, между признаками действует «и».
export const grammarFields = [
  {pos:"n", start:0, count:4}, {pos:"n", start:4, count:2}, {pos:"n", start:6, count:3},
  {pos:"v", start:9, count:3}, {pos:"v", start:12, count:2}, {pos:"v", start:14, count:2},
  {pos:"a", start:16, count:3}
].map(field => ({...field, mask: ((1 << field.count) - 1) << field.start}));

export function validGrammar(mask: number, pos: string) {
  if (!Number.isInteger(mask) || mask < 1 || mask >= (1 << 19)) return 0;
  // pos может содержать несколько кодов, но признаки относятся к одной части речи.
  let selected = "";
  for (const field of grammarFields) {
    const flags = mask & field.mask;
    if (!flags) continue;
    if ((flags & (flags - 1)) || (pos && !pos.includes(field.pos)) || (selected && selected !== field.pos)) return 0;
    selected = field.pos;
  }
  return mask;
}
