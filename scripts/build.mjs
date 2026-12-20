import { build } from "esbuild"
import { cp, mkdir, readFile } from "node:fs/promises"
import { createRequire } from "node:module"

// 将本地 SDK 和程序一起编译，DSH 服务与运行库由宿主和 npm 负责加载。
const require = createRequire(import.meta.url)
const { dependencies, name } = require("../package.json")
await mkdir("dist", { recursive: true })
await build({
  entryPoints: { index: "src/index.ts", llm: "src/llm/index.ts" },
  platform: "node",
  target: "node24",
  bundle: true,
  format: "esm",
  splitting: true,
  chunkNames: "common",
  outdir: "dist",
  external: ["@deepseek-ai/*", ...Object.keys(dependencies)],
})
await cp("src/llm/templates", "dist/templates", { recursive: true })

// 浏览器入口由 DSH 的模块加载器调用，共用宿主的 React 和主题。
const css = JSON.stringify(await readFile("src/client.css", "utf8"))
await build({
  entryPoints: ["src/client.tsx"],
  outfile: "dist/client.js",
  platform: "browser",
  target: "es2022",
  format: "cjs",
  bundle: true,
  external: ["react", "react/jsx-runtime"],
  banner: { js: `window.__ModuleLoader__.load({id:${JSON.stringify(name)}, factory: require => {
    const module = { exports: {} }; const exports = module.exports;` },
  footer: { js: `return module.exports }, meta: () => ({ stylesheets: {"client.css": { text: () => ${css} }} }) });` },
})
