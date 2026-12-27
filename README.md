# Russian Rhymes

An **offline Russian rhyming dictionary** for [Obsidian](https://obsidian.md): rhymes, stress marks, meanings, synonyms and phrase rhymes. Made for songwriters, poets and rappers who write in Russian.

Русское описание: [README.ru.md](README.ru.md)

In **3.0.2**, Multi shows Ready-made phrases first, followed by Compound rhymes and One word. The rhyme constructor stays at the bottom.

## Highlights

- **Rhymes by sound, not by spelling** — a phonetic rhyme key (stress-tail normalization: vowel reduction, final devoicing, consonant clusters) groups words the way they actually sound. Four tiers: exact · near · slant (consonance) · assonance, plus alliteration.
- **Multi** — select a phrase and press Ctrl+C twice. For a single word, open Multi manually. Ready-made phrases from the phrase and idiom dictionaries come first. Compound rhymes lists generated pairs such as «пистоле́т» → «три́ста лет». With a phrase, the One word group also offers reverse matches such as «вы́шел вон» → «эшело́н».
- **Automatic suggestions** run offline. Adjust stress or the vocabulary slider to recalculate them. Each group initially shows up to six results. Click to copy or right-click to save to the stash. Ranking uses rhythm, sound and basic grammar checks. Some combinations can still sound unnatural or make little sense.
- **Rhyme constructor** — below all results, two columns rhyme the first and last stressed words of the query. Each column scrolls on its own. Click a word to put it in the pair; double-click to search rhymes for that word. The left column also rhymes the stressed syllable, so «красный» can meet «алмаз» or «рас», and «хитрый» can meet «грехи». The right column can meet a close last syllable, so «чел» can meet «ничем». Choose a word on the left to see up to ten suggestions ranked by the sound of the entire phrase. The other words stay grouped by syllable count. Matching allows an extra unstressed syllable before the first stress. The constructor does not check grammar or meaning.
- **When no dictionary phrase matches**, Multi shows any alternatives for the last two words, a looser rhythm, and matches outside the selected vocabulary level. Each group initially shows up to four suggestions. Your vocabulary setting stays unchanged.
- **Stress marks** — type «за́мок» or «замо́к» with the accent included, or click any vowel to change the stress. The dictionary restores ё in common forms such as «живёт» and uses context for phrases like «со́рок минут» and «в глаза́». On Multi, a vowel click sets or clears stress for the current query only. Manual choices on the Rhymes tab are remembered, and the list of remembered ones sits in the settings, one click to forget.
- **Meaning tab** — definitions with usage examples and etymology (from Russian Wiktionary), plus a collapsible word-forms table.
- **English ↔ Russian** — select or type an English word to see offline Russian translations; Russian words also show English equivalents in **Meaning**. Double-click any translation to search for it.
- **Associations tab** — synonyms, antonyms, hypernyms/hyponyms, related words, set phrases, proverbs, associations, metagrams and anagrams, each in a collapsible section.
- **Vocabulary and parts of speech** — the slider includes every level from core vocabulary through the selected level. Open **Parts of speech**. Uncheck a part of speech to exclude it, choose **Only** to keep just that one, or **All** to restore all parts of speech. Quality, syllables, clausula, grammar, style and meaning sit under **Filters**.
- **Style and grammar** — choose one of 13 usage labels or combine grammatical features such as noun gender and animacy, verb aspect and transitivity, or adjective type. Entries without the selected labels are excluded.
- **Word senses** — synonyms are grouped by definition. Changing stress switches readings where Wiktionary distinguishes them. Associations include parts, wholes, coordinate terms and homophones. Matches inferred from IPA are marked separately.
- **"By meaning" filter** — highlight or isolate rhymes that are also related in meaning.
- **Filter by category** — the word's mood (light · dark · neutral) and its semantic category (person, place, thing, animal… or just "concrete"/"abstract"). Each option carries a count, so you see how many rhymes it keeps before you pick it. Not every word is marked, so only the marks present in the current list are offered.
- **Stash** — right-click words you want to keep; they collect into a folded list under the tabs. One button drops it into the note, one word per line.
- **Offline lookup** — search and IPA transcriptions work offline. In Meaning, Listen online requests a pronunciation recording from Wikimedia Commons only when clicked. The source link includes attribution and license details.
- **Light on memory** — the two largest parts of the dictionary (definitions and word forms, ~360 MB of text) are read from disk in compressed blocks instead of being held in RAM: a lookup touches tens of kilobytes and only a ~50 KB index stays resident. You also choose what is preloaded at startup — nothing, rhymes, or rhymes and meanings.
- **Personal dictionaries** — import your own Lingvo/GoldenDict `.dsl` / `.dsl.dz` files and reorder them; re-importing the same dictionary updates it instead of adding a second copy.
- **Works on mobile and desktop.**

## Usage

- Select a word or phrase and press **Ctrl+C twice** quickly (the delay is configurable; set it to 0 to disable). A phrase opens **Multi**. A single word opens **Rhymes**; the other tabs still use the last word of a phrase.
- Or open the panel from the ribbon (feather icon) / the command palette and type a word or phrase.
- Or right-click a word in the editor → **Rhymes for "…"**.

In the panel: single-click a word to copy it, double-click to jump into its rhymes, right-click to add it to the stash. In the constructor, a single click picks the word for the pair. After a double `Ctrl+C`, keep holding `Ctrl` and tap `Alt` to cycle through the sections (`Ctrl + ← / →` and horizontal swipe on mobile also work).

## Dictionary and updates

Obsidian installs only the plugin code (`main.js`, `manifest.json`, `styles.css`). The dictionary itself (~94 MB) is **downloaded on first use** from this repository's GitHub release:

- When you open the panel without a dictionary, tap **Download dictionary (~94 MB)** — a progress indicator is shown.
- The files are stored inside the plugin folder and never leave your device afterwards.
- The download URL is configurable in Settings if you want to self-host the dictionary.

The first download is manual. By default, the plugin checks the dictionary file list once a day and offers an update. In **Settings → Russian Rhymes → Dictionary updates**, choose **Manual only** to disable background requests or **Download automatically** to install changes without prompting. You can also check for updates manually. Lookups work offline.

**Download it once, not once per device.** Obsidian Sync does not reach inside a plugin's folder,
so by default every device fetches its own copy. Point **Dictionary folder (for sync)** in the
settings at a folder inside your vault and the plugin moves the dictionary there; Sync then carries
it like any other file and your phone never downloads anything. Requires "sync all other file types"
in Sync settings. The folder is hidden from the file explorer along with the personal-dictionary one.

Since 2.0.0 the two biggest shards ship as `*.blk.gz` — a gzip file made of independent ~64 KB
members — next to a small `*.blkidx.gz` listing the first key and byte offset of every block. The
plugin fetches a single block with an HTTP `Range` request and inflates only that. Where ranged
reads are unavailable the file is simply read whole, exactly as before: `*.blk.gz` is still an
ordinary gzip archive.

## Installation

**From the Community Plugins catalog** (once accepted): Settings → Community plugins → Browse → search "Russian Rhymes" → Install → Enable.

**Manually:** download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/mrrepac/russian-rhymes/releases) into `<your vault>/.obsidian/plugins/russian-rhymes/`, then enable the plugin in Settings → Community plugins.

## Data sources & licenses

The **plugin code** is MIT-licensed (see [LICENSE](LICENSE)). The **dictionary data** is compiled from open datasets and carries their licenses:

- Word stress & frequencies — [Koziev/NLP_Datasets](https://github.com/Koziev/NLP_Datasets) (`all_accents`, `term2freq`) — **CC0**
- Inflection paradigms & homograph variants — [OpenRussian.org](https://en.openrussian.org/) via [Badestrand/russian-dictionary](https://github.com/Badestrand/russian-dictionary) — **CC BY-SA 4.0**
- Definitions, word forms, synonyms, antonyms, etymology, relations, phrases, idioms, proverbs, metagrams, anagrams, and modern vocabulary — **Russian Wiktionary** via [kaikki.org](https://kaikki.org/) — **CC BY-SA 4.0**
- Word associations, sentiment (KartaSlovSent) and semantic categories (open_semantics) — [KartaSlov](https://kartaslov.ru/) ([dkulagin/kartaslov](https://github.com/dkulagin/kartaslov)) — **CC BY-NC-SA 4.0**
- English ↔ Russian translations — [FreeDict / WikDict](https://download.freedict.org/generated/eng-rus/) (2025.11.23, based on Wiktionary via DBnary) — **CC BY-SA 3.0 Unported**

The Russian dictionary layers retain the licenses above (the KartaSlov layers are additionally **NonCommercial**); the separate FreeDict translation shard retains **CC BY-SA 3.0 Unported**. Attribution is also shown in-app.

## Development

`main.js` is bundled from `src/` with esbuild:

```
npm ci
npm run build
```

Copy `main.js` (together with `manifest.json` and `styles.css`) into
`<vault>/.obsidian/plugins/russian-rhymes/` and reload the plugin to test. The bundle is committed
next to the sources so that manual installs and the release assets stay in step; the release
workflow rebuilds it and fails the release if the committed file disagrees, so build before you
commit. The output is deliberately not minified.

The headless test suite and the scripts that compile the dictionary from the sources above are
kept outside this repository. `dict/` is not committed either — the data is published under the
`dict` tag and downloaded by the plugin on first use. Pushing a version tag (`3.0.2`) publishes a
release with the three plugin files.

## License

[MIT](LICENSE) © 2026 mrrepac
