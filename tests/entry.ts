/*
 * Точка входа только для тестов: собирает те же исходники, что и плагин, но выносит
 * наружу классы и чистые функции, которых в main.js нет (там наружу торчит один
 * класс плагина). Тестовый бандл не входит в релиз.
 */
export { RhymeDict } from "../src/dict";
export { RhymesView } from "../src/view";
export { convertDsl } from "../src/dsl";
export * as phonetics from "../src/phonetics";
export { default as RussianRhymesPlugin } from "../src/main";
export * as multi from "../src/multi";
export { generateRhymes } from "../src/generate";
