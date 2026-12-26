// Дополнительные офлайн-словари. node --max-old-space-size=4096 tools/build-wiki.mjs [styles ...]
// Только файлы из списка ниже, без пересборки старой базы и без доступа к личным словарям.
import { createReadStream, readFileSync, writeFileSync, statSync } from "node:fs";
import { createGunzip, gzipSync, gunzipSync } from "node:zlib";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, "..", "dict");
const wordRE = /^[а-яё]+(-[а-яё]+)*$/;
const vowels = /[ауоыиэяюёе]/g;
const positions = w => Array.from(w.matchAll(vowels), m => m.index);
function stress(w, o) {
  const vs = positions(w);
  if (vs.length === 1) return vs[0];
  for (const h of o.hyphenations || []) {
    const s = h.parts.join("").toLowerCase().normalize("NFD").replace(/[\u0300·]/g, "").normalize("NFC");
    const i = s.indexOf("\u0301") - 1;
    if (vs.includes(i) && s.replace("\u0301", "") === w) return i;
  }
  if (w.includes("ё")) return w.indexOf("ё");
  return -1;
}
function add(map, key, value) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(value);
}
function save(name, lines) {
  if (!lines.length || lines.some(x => /[\r\n]/.test(x))) throw Error(name);
  const data = gzipSync(lines.sort().join("\n"), { level: 9 });
  writeFileSync(join(dir, name + ".txt.gz"), data);
  console.log(name, lines.length, data.length, "bytes");
}
function saveSets(name, map) {
  save(name, Array.from(map, ([w, set]) => w + "\t" + [...set].join("|")));
}

// Коды сохраняются в настройках. Новые разряды добавлять в конец.
const categories = [
  "Разговорные выражения", "Устаревшие выражения", "Выражения с переносным значением",
  "Книжные выражения", "Жаргонизмы", "Поэтические выражения", "Военные термины",
  "Музыкальные термины", "Матерные выражения", "Ироничные выражения",
  "Сленговые выражения", "Криминальный жаргон", "Театральные термины"
];
const styles = new Map();
function collectStyle(w, o, s) {
  let mask = 0;
  for (const sense of o.senses || []) for (const c of sense.categories || []) {
    const i = categories.indexOf((c.name || c).replace(/\/ru$/, ""));
    if (i >= 0) mask |= 1 << i;
  }
  if (mask) add(styles, w, s + ":" + mask);
}
function finishStyles() {
  saveSets("styles", styles);
  const words = new Set(gunzipSync(readFileSync(join(dir, "words.txt.gz"))).toString().split("\n").map(l => l.split("\t", 1)[0]));
  console.log("direct:", [...styles.keys()].filter(w => words.has(w)).length);
  categories.forEach((label, i) => console.log(label, [...styles.values()].filter(set =>
    [...set].some(row => Number(row.split(":")[1]) & (1 << i))).length));
}

function ipaStress(w, ipa) {
  const vs = positions(w);
  const mark = ipa.indexOf("ˈ");
  const nuclei = [...ipa.matchAll(/[aɛeiɨouəɐɪʊɵæɔɑɯɜɒɘ](?!̯)/gu)];
  if (vs.length !== nuclei.length || !vs.length || (vs.length > 1 && mark < 0)) return -1;
  return vs[nuclei.filter(m => m.index < mark).length] ?? -1;
}
function sounds(o) {
  return (o.sounds || []).filter(x => !x.tags?.includes("plural"));
}
const bySound = new Map(), direct = [], targets = new Map(), aliases = new Map();
let rawHomophones = new Set();
function collectHomophones(w, o, s) {
  if (o.sounds?.some(x => x.homophones?.length)) rawHomophones.add(w);
  if (w !== o.word || w.length < 2) return;
  for (const sense of o.senses || []) {
    for (const alt of sense.alt_of || []) add(aliases,w,alt.word);
    const match = sense.glosses?.at(-1)?.match(/(?:то же,? что и? ?|вариант (?:написания )?)([а-яё-]+)/i);
    if (match) add(aliases,w,match[1]);
  }
  for (const sound of sounds(o)) {
    const ipa = (sound.ipa || "").replace(/^\[|\]$/g, "").trim();
    const si = ipaStress(w, ipa);
    const stress = si >= 0 ? si : s;
    if (stress < 0) continue;
    for (const item of sound.homophones || []) {
      const other = item.replace(/́/g, "");
      if (wordRE.test(other) && other.length >= 2) direct.push([w, stress, other]);
    }
    // Сравниваем полное произношение заголовка. Не берём списки вариантов,
    // названия букв, ударение другой формы и заглавные имена.
    if (si < 0 || (s >= 0 && si !== s) || /[^a-z\u0250-\u02ff\u0300-\u036f]/u.test(ipa)
        || o.pos === "character" || o.tags?.includes("abbreviation")) continue;
    add(bySound, ipa, w + ":" + si);
    add(targets, w, si);
  }
}
function finishHomophones() {
  const pairs = new Map();
  let groups = 0;
  function link(w, s, other) {
    if (w.replace(/ё/g,"е") !== other.replace(/ё/g,"е")) add(pairs,w,s + ":" + other);
  }
  for (const [w,s,other] of direct) {
    link(w,s,other);
    const vs = positions(other);
    const ts = targets.get(other);
    const otherStress = vs.length === 1 ? vs[0] : ts?.size === 1 ? [...ts][0] : -1;
    if (otherStress >= 0) link(other,otherStress,w);
  }
  console.log("raw", rawHomophones.size, "explicit + reverse", pairs.size);
  const declared = new Map([...pairs].map(([word,set]) => [word,new Set(set)]));
  const spelling = w => w.replace(/э/g,"е").replace(/(.)\1+/g,"$1").replace(/-/g,"");
  for (const set of bySound.values()) {
    if (set.size < 2 || set.size > 10) continue;
    const entries = [...set].map(v=>v.split(":"));
    if (new Set(entries.map(([w])=>w.replace(/ё/g,"е"))).size < 2) continue;
    let valid = false;
    for (const [w,s] of entries) for (const [other] of entries) {
      if (w.replace(/ё/g,"е") === other.replace(/ё/g,"е") || spelling(w) === spelling(other) || aliases.get(w)?.has(other) || aliases.get(other)?.has(w)) continue;
      valid = true;
      if (!declared.get(w)?.has(s + ":" + other)) link(w,s,"?" + other);
    }
    if (valid) groups++;
  }
  console.log("IPA groups",groups);
  saveSets("homophones",pairs);
}


function saveBlocks(name, lines) {
  const blocks = [], index = [];
  let bytes = 0, pending = "", first = "";
  function flush() {
    const buf = gzipSync(pending, {level:9});
    index.push([first,bytes,buf.length].join("\t"));
    blocks.push(buf);
    bytes += buf.length;
    pending = "";
  }
  for (const line of lines.sort()) {
    if (!pending) first = line.split("\t",1)[0];
    pending += line + "\n";
    if (pending.length >= 60000) flush();
  }
  if (pending) flush();
  writeFileSync(join(dir,name + ".blk.gz"),Buffer.concat(blocks));
  writeFileSync(join(dir,name + ".blkidx.gz"),gzipSync(index.join("\n")));
  console.log(name, lines.length, blocks.length, bytes);
}
// То же нормализованное толкование, что и в definitions. Сопоставление по тексту
// переживает перестановку и склейку омонимов в старой версии словаря.
function glossOf(sense) {
  return (sense.glosses?.at(-1) || "").replace(/[\x1c-\x1f]/g," ").replace(/\s+/g," ")
    .replace(/\[\d+\]\s*$/g,"").replace(/(?:,\s*){2,}/g,", ").replace(/^[\s,;]+/,"").trim();
}
function terms(items,w) {
  return [...new Set(items.map(x => x.word?.toLowerCase().replace(/́/g,"").trim())
    .filter(t => t && t !== w && /^[а-яё]+([ -][а-яё]+){0,4}$/.test(t)))];
}
const articles = new Map(), multiple = new Set();
const homographs = new Set();
const formLabels = {
  past:"прош.", present:"наст.", future:"буд.", imperative:"повел.", participle:"прич.", adverbial:"дееприч.",
  active:"действ.", passive:"страд.", "short-form":"кратк.", comparative:"сравн.",
  "first-person":"1л.", "second-person":"2л.", "third-person":"3л.", nominative:"И.", genitive:"Р.",
  dative:"Д.", accusative:"В.", instrumental:"Т.", prepositional:"П.", locative:"М.", vocative:"Зв.",
  masculine:"м.", feminine:"ж.", neuter:"с.", singular:"ед.", plural:"мн."
};
function details(w,o) {
  if (!homographs.has(w)) return {};
  const forms = [];
  for (const {form,tags=[]} of o.forms || []) {
    if (!form || /[\s/]/.test(form) || tags.includes("stressed")) continue;
    const label = Object.keys(formLabels).filter(k=>tags.includes(k)).map(k=>formLabels[k]).join(" ");
    const text = form.replace(/[^Ѐ-ӿ́\-]/g,"");
    if (label && text) forms.push({label,form:text});
    if (forms.length >= 40) break;
  }
  const etymology = (o.etymology_texts || []).join(" ");
  return { forms, etymology: etymology.includes("??") ? "" : etymology };
}
function collectSenses(w,o,s) {
  if (!o.senses?.length || o.senses.every(x => x.form_of?.length || x.tags?.includes("form-of"))) return;
  if (s < 0) s = ipaStress(w,sounds(o).find(x=>x.ipa)?.ipa || "");
  const indices = new Set(o.synonyms?.map(x=>x.sense_index).filter(Boolean));
  if (indices.size > 1) multiple.add(w);
  const senses = o.senses.map((sense,i) => {
    const record = { gloss: glossOf(sense) };
    for (const key of ["synonyms","antonyms","hypernyms","hyponyms"]) {
      const list = terms((o[key] || []).filter(x => x.sense_index === i+1),w);
      if (list.length) record[key] = list;
    }
    return record;
  });
  const related = terms(o.related || [],w);
  if (!articles.has(w)) articles.set(w,[]);
  articles.get(w).push({s,senses, ...details(w,o), ...(related.length ? {related:related.slice(0,24)} : {})});
}
function finishSenses() {
  const lines = [];
  let ambiguous = 0, separated = 0;
  for (const [w,entries] of articles) {
    const distinct = new Set(entries.map(a=>a.s).filter(s=>s>=0)).size > 1;
    const rows = entries.flatMap(a=>a.senses).filter(x=>x.synonyms?.length);
    if (!distinct && !rows.length) continue;
    if (distinct) ambiguous++;
    if (rows.length > 1) separated++;
    if (!distinct) for (const a of entries) {
      delete a.related;
      delete a.forms;
      delete a.etymology;
      a.senses = a.senses.filter(x=>x.synonyms).map(({gloss,synonyms})=>({gloss,synonyms}));
    }
    lines.push(w+"\t"+JSON.stringify(entries.filter(a=>a.senses.length)));
  }
  console.log("synonyms: multiple in one article",multiple.size,"separated",separated,"stresses",ambiguous);
  saveBlocks("senses",lines);
  articles.clear();
}


const relations = new Map();
const kinds = ["meronyms","holonyms","coordinate_terms"];
const rawRelations = kinds.map(()=>new Set());
function collectRelations(w,o,s) {
  if (!kinds.some(key=>o[key]?.length)) return;
  if (s < 0) s = ipaStress(w,sounds(o).find(x=>x.ipa)?.ipa || "");
  for (const [i,key] of kinds.entries()) {
    if (!o[key]?.length) continue;
    rawRelations[i].add(w);
    const indices = new Set(o[key].map(x=>x.sense_index));
    for (const index of indices) {
      const items = terms(o[key].filter(x=>x.sense_index===index),w);
      if (!items.length) continue;
      const sense = o.senses?.[index-1];
      if (!relations.has(w)) relations.set(w,[]);
      relations.get(w).push({s,key,items,gloss:sense ? glossOf(sense) : ""});
    }
  }
}
function finishRelations() {
  kinds.forEach((key,i)=>console.log(key,rawRelations[i].size,
    [...relations.values()].filter(rows=>rows.some(x=>x.key===key)).length));
  save("relations",Array.from(relations,([w,rows])=>w+"\t"+JSON.stringify(rows)));
}


const pronunciations = new Map(), hasIPA = new Set(), hasAudio = new Set();
function collectPronunciation(w,o,s) {
  for (const sound of o.sounds || []) {
    if (sound.ipa) hasIPA.add(w);
    if (sound.audio) hasAudio.add(w);
    const plural = !!sound.tags?.includes("plural");
    const ipa = (sound.ipa || "").trim();
    const si = plural ? s : ipaStress(w,ipa);
    const audio = sound.audio && /^https:\/\/upload\.wikimedia\.org\/wikipedia\/commons\//.test(sound.mp3_url)
      ? [sound.audio,sound.mp3_url] : null;
    if (!ipa && !audio) continue;
    add(pronunciations,w,JSON.stringify([si < 0 ? s : si,ipa,plural?1:0,audio]));
  }
}
function finishPronunciation() {
  console.log("raw ipa/audio",hasIPA.size,hasAudio.size);
  const lines = [];
  let compared=0, agree=0, playable=0;
  for (const [w,rows] of pronunciations) {
    lines.push(w+"\t["+[...rows].join(",")+"]");
    if ([...rows].some(r=>JSON.parse(r)[3])) playable++;
  }
  for (const line of gunzipSync(readFileSync(join(dir,"words.txt.gz"))).toString().split("\n")) {
    const [w,variants] = line.split("\t");
    if (!pronunciations.has(w) || positions(w).length < 2) continue;
    const stresses = variants.split(";").map(v=>parseInt(v.split(",")[0],36));
    const ipaStresses = [...pronunciations.get(w)].map(r=>JSON.parse(r))
      .filter(([,ipa,p])=>ipa && !p).map(([,ipa])=>ipaStress(w,ipa)).filter(s=>s>=0);
    if (!ipaStresses.length) continue;
    compared++;
    if (ipaStresses.some(s=>stresses.includes(s))) agree++;
  }
  console.log("with MP3",playable,"IPA stress comparison",compared,"match",agree,"different",compared-agree);
  saveBlocks("pronunciation",lines);
  pronunciations.clear();
}


// Сохраняем отдельную маску для каждой статьи. У омонимов нельзя объединять
// признаки разных разборов в вымышленное сочетание рода и одушевлённости.
const tags = [
  "masculine","feminine","neuter","common","animate","inanimate",
  "declension-1","declension-2","declension-3",
  "perfect","imperfective","biaspectual","transitive","intransitive","reflexive","nonreflexive",
  "qualitative","relative","possessive"
];
const grammar = new Map();
function collectGrammar(w,o,s) {
  const pos = {noun:"n",verb:"v",adj:"a"}[o.pos];
  if (!pos || w !== o.word || !o.tags?.length || o.tags.includes("participle") || o.tags.includes("gerund")) return;
  const traits = new Set(o.tags);
  if (pos==="v") {
    if (/(ся|сь)$/.test(w)) traits.add("reflexive");
    else if (!traits.has("reflexive") && /(ть|ти|чь)$/.test(w)) traits.add("nonreflexive");
  }
  let mask = 0;
  tags.forEach((tag,i)=>{ if (traits.has(tag)) mask |= 1 << i; });
  mask &= pos === "n" ? 511 : pos === "v" ? 65024 : 458752;
  if (mask) add(grammar,w,pos + s + ":" + mask.toString(36));
}
function finishGrammar() {
  saveSets("grammar",grammar);
  const totals = tags.map(()=>0);
  for (const set of grammar.values()) {
    let all = 0;
    for (const x of set) all |= parseInt(x.split(":")[1],36);
    tags.forEach((_,i)=>{ if (all & (1<<i)) totals[i]++; });
  }
  console.log(tags.map((t,i)=>t+" "+totals[i]).join(", "));
}

const stages = {
  styles: [collectStyle, finishStyles],
  homophones: [collectHomophones, finishHomophones],
  senses: [collectSenses, finishSenses],
  relations: [collectRelations, finishRelations],
  pronunciation: [collectPronunciation, finishPronunciation],
  grammar: [collectGrammar, finishGrammar]
};
const args = process.argv.slice(2);
const run = (args.length ? args : Object.keys(stages)).map(k => {
  if (!Object.hasOwn(stages, k)) throw Error(k);
  return stages[k];
});
if (run.includes(stages.senses)) {
  for (const row of gunzipSync(readFileSync(join(dir,"words.txt.gz"))).toString().split("\n")) {
    if (row.includes(";")) homographs.add(row.split("\t",1)[0]);
  }
}
const input = createReadStream(join(here, "sources", "kaikki-ru.jsonl.gz")).pipe(createGunzip());
for await (const line of createInterface({input, crlfDelay: Infinity})) {
  const o = JSON.parse(line);
  const w = o.word.toLowerCase();
  if (!wordRE.test(w)) continue;
  const s = stress(w, o);
  for (const [collect] of run) collect(w, o, s);
}
for (const [,finish] of run) finish();

// Обновляем только публичные дополнения в существующем манифесте.
// Не сканируем папку с личными словарями и резервными копиями.
const manifest = JSON.parse(readFileSync(join(dir,"files.json"),"utf8"));
const files = new Map(manifest.files.map(f=>[f.name,f]));
for (const [name, stage] of Object.entries(stages)) {
  if (!run.includes(stage)) continue;
  const suffixes = ["senses","pronunciation"].includes(name) ? ["blk","blkidx"] : ["txt"];
  for (const suffix of suffixes) {
    const file = name+"."+suffix+".gz";
    files.set(file,{name:file,size:statSync(join(dir,file)).size});
  }
}
manifest.files = [...files.values()].sort((a,b)=>a.name < b.name ? -1 : 1);
manifest.total = manifest.files.reduce((sum,f)=>sum+f.size,0);
writeFileSync(join(dir,"files.json"),JSON.stringify(manifest));
console.log(manifest.files.length,"files",manifest.total,"bytes");
