/* Сборка тестового бандла: те же настройки, что у плагина, но с экспортом внутренностей. */
import esbuild from "esbuild";

await esbuild.build({
  entryPoints: ["tests/entry.ts"],
  bundle: true,
  outfile: "tests/bundle.cjs",
  format: "cjs",
  target: "es2018",
  platform: "node",
  external: ["obsidian"],
  sourcemap: false,
  minify: false,
  logLevel: "warning",
});
