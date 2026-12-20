import { build } from "esbuild"
import { cp, mkdir } from "node:fs/promises"
import { createRequire } from "node:module"

// 将本地 SDK 和程序一起编译，DSH 服务与运行库由宿主和 npm 负责加载。
const require = createRequire(import.meta.url)
const { dependencies } = require("../package.json")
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
