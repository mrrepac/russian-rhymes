// Запуск из корня проекта: node tests/enrich.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
const dir = mkdtempSync(join(tmpdir(), "rr-enrich-"));
const path = (name) => join(dir, name);
try {
  for (const sub of ["src", "tools/sources", "dict"]) mkdirSync(path(sub), {recursive:true});
  for (const file of ["src/phonetics.js", "tools/build-enrich.mjs"]) copyFileSync(file, path(file));
  const cases = [
    ["шоураннер", "шо̀ура́ннер"], ["видеоокно", "вѝдеоокно́"],
    ["интернет-магазин", "интернѐт-магази́н"], ["яжемать", "я̀жема́ть^△"],
    ["диджей-сет", "дѝджей-се́т"], ["полусладкий", "по̀лусла́дкий", "adj"],
    ["трали-вали", "тра̀ли-ва́ли"], ["трали-вали", "трали-ва́ли", "interj"],
    ["агроучасток", "а̀гроучасток"], ["магазин", "ма̀гази́на"],
    ["дорога", "до̀рога́"], ["берёза", "берёза"]
  ];
  const lines = cases.map(([word,form,pos="noun"]) => JSON.stringify({word,pos,forms:[{form}]}));
  const syllables = (word, parts, extra = {}) => JSON.stringify({
    word, pos: "verb", hyphenations: [{parts}], ...extra
  });
  lines.unshift(
    syllables("фристайлить", ["фри","ста́й","лить"]),
    syllables("хайпить", ["ха́й","пить"], {senses:[{categories:[{name:"Сленг"}]}]}),
    syllables("видеоряд", ["вѝ","де","о","ря́д"], {pos:"noun"}),
    syllables("выкопавшийся", ["вы","ко́","пав","ший","ся"], {pos:"adj"}),
    syllables("преразвитый", ["пре","ра́з","ви","тый"], {tags:["participle"]}),
    syllables("замок", ["за́","мок"]), syllables("замок", ["за","мо́к"]), syllables("замок", ["за́","мок"]),
    syllables("дорога", ["до","ро","га́"]), syllables("шоураннер", ["шо́у","ран","нер"]),
    syllables("трали-вали", ["тра́","ли-ва","ли"]),
    syllables("поехал", ["по","е́","хал"], {senses:[{form_of:[{word:"поехать"}]}]}),
    syllables("Саратов", ["Са","ра́","тов"]), syllables("Тула", ["ту́","ла"]),
    syllables("лишний", ["ли́ш","ние"]), syllables("тишина", ["ти","ши","на"]),
    syllables("совет", ["со́","ве́т"]), syllables("гости", ["го","с́ти"]),
    syllables("мусор", ["му́",null,"сор"]), syllables("стена", ["стѐ","на"])
  );
  writeFileSync(path("tools/sources/kaikki-ru.jsonl.gz"), gzipSync(lines.join("\n")));
  const dict=path("dict/words.txt.gz");
  writeFileSync(dict, gzipSync("дорога\t3,7,n"));
  execFileSync(process.execPath, [path("tools/build-enrich.mjs")]);
  const actual = Object.fromEntries(gunzipSync(readFileSync(dict)).toString().split("\n").map(s=>s.split("\t")));
  assert.deepEqual(actual, {
    "фристайлить":"5,1,v", "хайпить":"1,5,v", "видеоряд":"6,1,n",
    "выкопавшийся":"1,1,a", "преразвитый":"4,1,a",
    "шоураннер":"4,1,n", "видеоокно":"8,1,n", "интернет-магазин":"e,1,n",
    "яжемать":"4,1,n", "диджей-сет":"8,1,n", "полусладкий":"6,1,a",
    "трали-вали":"7,5,i", "дорога":"3,7,n", "берёза":"3,1,n"
  });
  console.log("OK — " + lines.length + " входных статей");
} finally {
  rmSync(dir, {recursive:true, force:true});
}
