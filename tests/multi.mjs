// node tests/build.mjs && node tests/multi.mjs
import { strict as assert } from "node:assert";
import { bundle, diskAdapter, fakeApp, installFileFetch } from "./harness.mjs";
installFileFetch();
const { RhymeDict, RhymesView, RussianRhymesPlugin, multi } = bundle;
const app = fakeApp(diskAdapter(process.env.RR_DICT || process.cwd()));
const dict = new RhymeDict(app, "");
await dict.load();
const plugin = new RussianRhymesPlugin(app, { dir: "" });
const selection = "«Да́льний   свет!»";
assert.equal(plugin.wordFromEditor({ getSelection: () => selection }), "да́льний свет");
assert.equal(plugin.extractWord(selection), "свет");
assert.equal(multi.parseQuery("verse one\nкак ни крути"), "как ни крути");
assert.equal(multi.parseQuery("don't"), "don't");
assert.equal(multi.parseQuery("ни рыба ни мясо"), "ни рыба ни мясо");
const view = new RhymesView({}, {
  settings: plugin.settings, dict, getUserStress: () => undefined,
  setUserStress: () => assert.fail("Не менять словарное ударение"),
  getEditor: () => null
});
await view.onOpen();
await view.showWord(selection, "rhymes");
assert.equal(view.tab, "multi");
assert.equal(view.word, "свет");
assert.equal(view.inputEl.value, "да́льний свет");
const index = await dict.multiIndex();
assert.equal(await dict.multiIndex(), index);
const entries = Array.from(index.values()).flat();
assert.equal(new Set(entries.map(e => e.text)).size, entries.length);
const search = q => multi.findPhrases(index, multi.readPhrase(dict, q, () => undefined)).map(h => h.text);
assert(search("дальний свет").slice(0, 6).includes("ранний снег"));
assert(search("сгущать краски").slice(0, 4).includes("срубать бабки"));
assert(search("белый шум").includes("тесный круг"));
assert(search("пистолет").includes("без проблем"));
assert(search("дальний свет").every(w => !w.endsWith(" свет")));
const chip = view.bodyEl.byClass("rr-chip").find(c => c.text === "ра́нний снег");
assert(chip);
let copied = "";
view.writeClipboard = async w => { copied = w; return true; };
chip.fire("click", {});
assert.equal(copied, "ранний снег");
chip.fire("contextmenu", { preventDefault() {}, stopPropagation() {}, button: 2 });
assert.deepEqual(view.stash, ["ранний снег"]);
view.bodyEl.byClass("rr-vowel")[1].fire("click");
assert.equal(view.parts[0].stress, 5);
assert.equal(view.parts[1].stress, 2);
await view.showWord("сгущать краски");
assert.equal(view.tab, "multi");
view.bodyEl.byClass("rr-bigtab")[0].fire("click");
assert.equal(view.tab, "rhymes");
assert.equal(view.word, "краски");
await view.showWord("ночь", "rhymes");
assert.equal(view.tab, "rhymes");
await view.showWord("квазимяумба свет");
assert(view.bodyEl.text.includes("Укажите ударение"));
await view.showWord("пистолет", "multi");
assert(view.bodyEl.byClass("rr-chip").length);
assert.deepEqual(view.stash, ["ранний снег"]);
console.log("Проверены фразы, ритм, ударения, вкладки, копирование и копилка.", entries.length);
