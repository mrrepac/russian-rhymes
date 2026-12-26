// node tests/build.mjs && node tests/wiki.mjs
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { bundle, diskAdapter, fakeApp, installFileFetch, obsidian } from "./harness.mjs";
installFileFetch();
const root = process.env.RR_DICT || process.cwd();
const disk = diskAdapter(root);
const dict = new bundle.RhymeDict(fakeApp(disk), "");
await dict.load();
assert.equal(dict.status,"ready");
const settings = { lexLevel:6 };
const host = { settings, dict, saveSettings:async()=>{}, getUserStress:()=>undefined, setUserStress:()=>{}, getEditor:()=>null };
const v = new bundle.RhymesView({}, host);
await v.onOpen();
for (const [saved, level] of [
  [{lexShow:[true,false,false,false]},2], [{lexShow:[true,true,false,false]},4],
  [{lexShow:[true,true,true,false]},5], [{lexShow:[false,false,false,true]},6],
  [{showRare:true},6], [{lexLevel:3},3], [{lexLevel:7},5], [{lexLevel:1.5},5]
]) {
  const plugin = new bundle.RussianRhymesPlugin(fakeApp(disk), {dir:""});
  plugin.data = {settings:saved};
  await plugin.loadSettings();
  assert.equal(plugin.settings.lexLevel,level);
  assert.equal(plugin.settings.lexShow,undefined);
}
await v.showWord("формат");
const slider = v.bodyEl.byClass("rr-lex-slider")[0];
for (const [i,min] of [6,5,4,3,1,0].entries()) {
  slider.value = String(i+1);
  slider.fire("input");
  assert.equal(v.bodyEl.byClass("rr-lex-slider")[0], slider);
  assert.equal(v.filtered().length, v.soundList().filter(e=>e.f>=min).length);
  assert(v.filtered().every(e=>e.f>=min));
  assert.equal(v.bodyEl.byClass("rr-lex-current")[0].text.endsWith((i+1)+"/6"),true);
}
slider.fire("change");
const trigger = v.bodyEl.byClass("rr-pos-toggle")[0];
const menu = v.bodyEl.byClass("rr-pos-choices")[0];
assert(menu.hidden);
assert.equal(trigger.text.trim(),"Части речи");
trigger.fire("click");
assert(!menu.hidden);
const posRow = key => v.bodyEl.byClass("rr-pos-option").find(row=>row.getAttribute("data-pos")===key);
const toggle = key => {
  const box = posRow(key).all(e=>e.type==="checkbox")[0];
  box.checked = !box.checked;
  box.fire("change");
};
toggle("v");
assert.equal(trigger.text.trim(),"без гл.");
assert(!menu.hidden);
assert(v.filtered().length && v.filtered().every(e=>e.p!=="v"));
assert.equal(v.filtered().length, v.soundList().filter(e=>e.p!=="v").length);
toggle("a");
assert.equal(trigger.text.trim(),"без гл., прил.");
v.loadFilters();
assert(v.filtered().every(e=>e.p!=="v" && e.p!=="a"));
posRow("n").byClass("rr-pos-only")[0].fire("click");
assert.equal(v.posFilter,"n");
assert.equal(trigger.text.trim(),"сущ.");
assert(menu.hidden);
trigger.fire("click");
assert(v.filtered().length && v.filtered().every(e=>e.p==="n"));
v.grammarFilter=2;
toggle("v");
assert.equal(v.grammarFilter,2);
assert.equal(v.posFilter,"nv");
toggle("n");
assert.equal(v.grammarFilter,0);
assert(v.filtered().length && v.filtered().every(e=>e.p==="v"));
v.bodyEl.byClass("rr-pos-reset")[0].fire("click");
assert.equal(v.posFilter,"");
assert(menu.hidden);
assert.equal(trigger.text.trim(),"Части речи");
assert.equal(v.filtered().length,v.soundList().length);
assert(!v.filtersActive());
console.log("1. Перенос настроек, шесть уровней лексики и сочетания частей речи проверены");
await v.showWord("летит");
assert(dict.stylesOf("бит",1)&128);
assert(dict.stylesOf("бит",1)&16);
assert(dict.stylesOf("замок",1)&2);
assert(!(dict.stylesOf("замок",3)&2));
v.styleFilter = 128;
v.saveFilters();
v.loadFilters();
v.renderSoundResults();
assert.equal(v.styleFilter,128);
assert(v.filtered().length && v.filtered().every(e=>dict.stylesOf(e.word,e.s)&128));
console.log("2. Музыкальные",v.filtered().slice(0,10).map(e=>e.word));
v.clearFilters();
assert(!v.filtersActive());
for (const pair of ["гриб грипп","вести везти","компания кампания","грусть груздь","плач плачь","код кот","лук луг","плод плот"]) {
  const [a,b] = pair.split(" ");
  assert(dict.homophonesFor(a,null)?.groups.flat().includes(b),a);
  assert(dict.homophonesFor(b,null)?.groups.flat().includes(a),b);
}
await v.showWord("вести");
v.setStress(4);
assert(v.homophones.groups.flat().includes("везти"));
v.tab = "assoc";
v.renderBody();
assert(v.bodyEl.byClass("rr-ssec-label").some(x=>x.text==="Омофоны"));
v.setStress(1);
assert(!v.homophones?.groups.flat().includes("везти"));
console.log("3. Омофоны, оба направления и ударения проверены");
await v.showWord("бит");
for (const [syn, prefix] of Object.entries({разряд:"комп.",доля:"муз.",ритм:"жарг., муз.",такт:"театр.",бита:"жарг., техн."})) {
  const i = v.synonyms.groups.findIndex(g=>g.includes(syn));
  assert(v.synonyms.labels[i]?.startsWith(prefix),syn);
  assert(v.definitions.wiki.some(g=>g.senses.some(s=>s.synonyms?.includes(syn))),syn);
}
await v.showWord("замок");
for (const [s,yes,no] of [[1,"крепость","запор"],[3,"запор","дворец"],[1,"дворец","запор"]]) {
  v.setStress(s);
  assert(v.synonyms.groups.flat().includes(yes));
  assert(!v.synonyms.groups.flat().includes(no));
  const text=v.definitions.wiki.flatMap(g=>g.senses.map(x=>x.gloss)).join(" ");
  assert.equal(text.includes("запирания"),s===3);
  assert.equal(text.includes("здание"),s===1);
  assert(v.forms.rows.some(r=>r.form===(s===1?"за́мки":"замки́")));
  assert(v.relatedWords.has(yes) && !v.relatedWords.has(no));
}
console.log("4. Бит, за́мок и замо́к проверены");
for (const [w,key,items] of [["мост","meronyms",["перила","опора","пролёт"]],["снег","holonyms",["сугроб"]],["осень","coordinate_terms",["весна","зима","лето"]]]) {
  await v.showWord(w);
  v.tab="assoc";
  v.renderBody();
  for(const item of items) {
    assert(v.relations.get(key).groups.flat().includes(item),item);
    assert(v.bodyEl.byClass("rr-chip").some(el=>el.text===item));
    assert(v.relatedWords.has(item));
  }
}
assert(!dict.relationsFor("замок",1).has("holonyms"));
assert(dict.relationsFor("замок",3).has("holonyms"));
console.log("5. Мост, снег, осень и ударения проверены");
await v.showWord("замок");
v.tab = "meaning";
v.setStress(1);
v.renderBody();
let ipa = () => v.bodyEl.byClass("rr-ipa")[0].text;
assert(ipa().includes("ˈzamək") && !ipa().includes("zɐˈmok"));
assert.equal(v.bodyEl.byClass("rr-ipa-audio").length,0);
v.setStress(3);
assert(!ipa().includes("ˈzamək") && ipa().includes("zɐˈmok"));
assert.equal(v.bodyEl.byClass("rr-ipa-audio").length,1);
assert(!v.bodyEl.byClass("rr-ipa")[0].children.some(x=>x.tagName==="AUDIO"));
console.log("6. IPA и кнопка записи соответствуют ударению");
for (const [word,p,s,flags] of [
  ["осень","n",0,[1,5,8]],["кошки","n",1,[1,4,6]],["заплатил","v",6,[9,12,15]],
  ["читать","v",3,[10,12,15]],["мыться","v",1,[10,13,14]],["белый","a",1,[16]],["зимний","a",1,[17]]
]) {
  const mask = flags.reduce((a,i)=>a | (1<<i),0);
  assert(dict.grammarOf({word,p,s}).some(m=>(m&mask)===mask),word);
}
for (const [word,p,mask] of [["дорога","n",2],["лететь","v",512]]) {
  await v.showWord(word);
  v.tab="rhymes";
  v.grammarFilter=mask;
  v.posFilter=p;
  v.saveFilters();
  v.loadFilters();
  v.renderBody();
  const list=v.filtered();
  assert.equal(v.grammarFilter,mask);
  assert(list.length>0 && list.every(e=>e.p===p && dict.grammarOf(e).some(m=>m&mask)));
  console.log("7.",word,list.length,list.slice(0,8).map(e=>e.word));
  v.clearFilters();
}
assert.equal(v.grammarFilter,0);
settings.filterGrammar=3;
v.loadFilters();
assert.equal(v.grammarFilter,0);
assert.deepEqual(dict.missingShards,[]);

const file = name => readFileSync(join(root,"dict",name));
const manifest = JSON.parse(file("files.json"));
assert(manifest.files.every(f=>!f.name.startsWith("local-") && file(f.name).length===f.size));
for (const name of ["pronunciation","senses"]) {
  const data = file(name+".blk.gz");
  const index = gunzipSync(file(name+".blkidx.gz")).toString().split("\n");
  let end=0, previous="";
  for(const row of index) {
    const [first,from,size] = row.split("\t");
    assert.equal(+from,end);
    end+=+size;
    const block = gunzipSync(data.subarray(+from,end)).toString();
    assert(block.startsWith(first+"\t") && first>previous);
    previous=first;
    for (const line of block.trimEnd().split("\n")) assert(Array.isArray(JSON.parse(line.slice(line.indexOf("\t")+1))));
  }
  assert.equal(data.length,end);
}
obsidian.requestUrl = async()=>({text:JSON.stringify(manifest)});
assert.equal((await dict.updatePlan("https://example.invalid/")).changes.length,0);
const extra = /\/(grammar|styles|senses|relations|homophones|pronunciation)\./;
const old = new bundle.RhymeDict(fakeApp({...disk,stat:p=>extra.test(p)?null:disk.stat(p),exists:p=>!extra.test(p)&&disk.exists(p),readBinary:p=>{
  if(extra.test(p)) throw Error(p);
  return disk.readBinary(p);
}}),"");
await old.load();
assert.equal(old.status,"ready");
assert.deepEqual(old.missingShards,[]);
assert.equal((await old.updatePlan("https://example.invalid/")).changes.length,8);
assert(old.synonymsFor("замок").groups.flat().includes("запор"));
assert.equal((await old.readingFor("замок")).articles.length,0);
assert.deepEqual(await old.pronunciationFor("кот"),[]);
console.log("Блоки, манифест и совместимость со старой базой проверены");

const menuItems = [];
obsidian.Menu = class {
  addSeparator() { return this; }
  showAtPosition() {}
  addItem(build) {
    const item = {
      setTitle(title){ this.title=title;return this; },
      setChecked(checked){ this.checked=checked;return this; },
      setIsLabel(){ return this; },
      onClick(fn){ this.click=fn;return this; }
    };
    build(item);
    menuItems.push(item);
    return this;
  }
};
function openMore() {
  const box=v.bodyEl.byClass("rr-more-choices")[0];
  if (box?.hidden) v.bodyEl.byClass("rr-more-toggle")[0].fire("click");
}
function choose(filter, option) {
  openMore();
  menuItems.length=0;
  const btn=v.bodyEl.byClass("rr-fbtn").find(el=>el.text.includes(filter));
  assert(btn,filter);
  btn.fire("click");
  const item=menuItems.find(i=>i.title.startsWith(option+" ("));
  assert(item,option);
  item.click();
}
v.clearFilters();
await v.showWord("дорога");
v.tab="rhymes";
v.renderBody();
choose("грамматика","женский род");
choose("грамматика","1-е склонение");
choose("стиль","разговорные");
assert.equal(v.grammarFilter,66);
assert.equal(v.styleFilter,1);
assert(v.filtered().length && v.filtered().every(e=>dict.grammarOf(e).some(m=>(m&66)===66) && (dict.stylesOf(e.word,e.s)&1)));
console.log("Сочетание трёх признаков через меню",v.filtered().length);
choose("грамматика","1-е склонение");
assert.equal(v.grammarFilter,2);
v.bodyEl.byClass("rr-fclear")[0].fire("click");
assert(!v.filtersActive());
