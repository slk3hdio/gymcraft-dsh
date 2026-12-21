import assert from "node:assert/strict"
import test from "node:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"
import { parse } from "smol-toml"
import ts from "typescript"
import { Config } from "../dist/index.js"

const projectRoot = fileURLToPath(new URL("../", import.meta.url))

/** 创建独立工作区，并确保断言失败时也清理随机临时目录。 */
function temporaryWorkspace(t) {
  const directory = mkdtempSync(join(tmpdir(), "gymcraft-workspace-"))
  t.after(
    /** 仅删除当前测试创建的工作区。 */
    () => rmSync(directory, { recursive: true, force: true }))
  return directory
}

/** 从公开 Config 获取一份可修改的完整全局默认值。 */
function defaultOverrides() {
  return structuredClone(Config({}).overrides.get())
}

/** 在工作区内写入测试所需的项目文件，不创建工作区之外的配置。 */
function writeProject(directory, environment, llm) {
  const root = join(directory, ".gymcraft")
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, "environment.toml"), environment, "utf8")
  if (llm !== undefined) writeFileSync(join(root, "llm.toml"), llm, "utf8")
}

/** 读取 TOML 并普通化对象原型，便于严格比较配置语义。 */
function readToml(path) {
  return structuredClone(parse(readFileSync(path, "utf8")))
}

/** 用真实 TypeScript 类型检查确认实体字段没有进入持久化 Overrides。 */
function checkOverridesType() {
  const virtualPath = resolve(projectRoot, "tests/__workspace_overrides_type_test__.ts")
  const source = [
    'import type { Overrides } from "../src/options.js"',
    "// @ts-expect-error entity_uuid 不应成为可持久化的全局字段。",
    'const invalid: Overrides = { entity_uuid: "forbidden" }',
    "void invalid",
  ].join("\n")
  const options = {
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
  }
  const host = ts.createCompilerHost(options)
  const getSourceFile = host.getSourceFile.bind(host)
  /** 提供内存探针，其余模块仍按项目真实文件解析。 */
  host.getSourceFile = (fileName, languageVersion, ...args) => resolve(fileName) === virtualPath
    ? ts.createSourceFile(fileName, source, languageVersion, true)
    : getSourceFile(fileName, languageVersion, ...args)
  const program = ts.createProgram([virtualPath], options, host)
  const diagnostics = ts.getPreEmitDiagnostics(program)
  const messages = diagnostics.map(
    /** 将类型诊断转换为便于断言失败时阅读的纯文本。 */
    diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))
  assert.deepEqual(messages, [])
}

/** 从源码构建专用临时 bundle，再逐项验证工作区公开行为。 */
test("workspace.ts 公开行为", { timeout: 30000 }, async t => {
  const bundleDirectory = mkdtempSync(join(projectRoot, ".tmp-workspace-bundle-"))
  t.after(
    /** 清理动态导入所使用的临时 bundle。 */
    () => rmSync(bundleDirectory, { recursive: true, force: true }))
  const outfile = join(bundleDirectory, "workspace.mjs")
  await build({
    absWorkingDir: projectRoot,
    entryPoints: ["src/workspace.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    outfile,
    packages: "external",
  })
  const { readWorkspaceSettings, saveWorkspaceSettings } = await import(pathToFileURL(outfile).href)

  await t.test("缺少文件时只读有效全局值，不创建目录或文件", t => {
    const directory = temporaryWorkspace(t)
    const overrides = defaultOverrides()
    Object.assign(overrides, {
      address: "global.example:50051", seed: 23, disable_vanilla_ai: false,
      max_actions_per_step: 4, max_steps: 99, task: "GLOBAL_TASK",
      default_timeout_seconds: 4, max_timeout_seconds: 9, max_invalid_retries: 1,
      float_precision: 5, feedback_fields: ["gymcraft:menu"],
    })
    overrides.components = {
      ...overrides.components,
      move_to: { ...overrides.components.move_to, speed: 2.5 },
      custom_global: { threshold: 3, enabled: true },
    }
    const snapshot = readWorkspaceSettings(directory, overrides)
    assert.equal(snapshot.directory, directory)
    assert.equal(snapshot.environmentPath, join(directory, ".gymcraft", "environment.toml"))
    assert.equal(snapshot.llmPath, join(directory, ".gymcraft", "llm.toml"))
    assert.equal(snapshot.environmentExists, false)
    assert.equal(snapshot.llmExists, false)
    assert.match(snapshot.revision, /^[0-9a-f]{64}$/)
    assert.deepEqual(snapshot.explicit, {})
    assert.deepEqual(snapshot.values, overrides)
    assert.equal(existsSync(join(directory, ".gymcraft")), false)
    assert.equal(existsSync(snapshot.environmentPath), false)
    assert.equal(existsSync(snapshot.llmPath), false)
  })

  await t.test("保存两份 TOML并移除实体字段，未覆盖项继续继承全局", t => {
    const directory = temporaryWorkspace(t)
    const defaults = defaultOverrides()
    writeProject(directory, '[environment]\nentity_uuid = "remove-me"\n')
    const before = readWorkspaceSettings(directory, defaults)
    const saved = saveWorkspaceSettings(directory, defaults, before.revision, before.explicit)
    assert.equal(existsSync(before.environmentPath), true)
    assert.equal(existsSync(before.llmPath), true)
    assert.equal(saved.environmentExists, true)
    assert.equal(saved.llmExists, true)
    const environment = readToml(before.environmentPath)
    const llm = readToml(before.llmPath)
    assert.equal(Object.hasOwn(environment.environment, "entity_uuid"), false)
    assert.equal(environment.environment.address, undefined)
    assert.equal(environment.reset.seed, undefined)
    assert.equal(environment.reset.options.disable_vanilla_ai, undefined)
    assert.equal(environment.reset.options.max_actions_per_step, undefined)
    assert.equal(environment.reset.options.max_steps, undefined)
    assert.equal(llm.task, undefined)
    assert.equal(llm.default_timeout_seconds, undefined)
    assert.deepEqual(saved.explicit, {})
    assert.deepEqual(saved.values, { ...defaults, seed: undefined, max_steps: undefined })
  })

  await t.test("保存保留未建模顶层选项、自定义组件参数及 LLM completions", t => {
    const directory = temporaryWorkspace(t)
    const overrides = defaultOverrides()
    writeProject(directory, [
      '[environment]', 'address = "preserve.example:50051"', '',
      '[reset]', 'seed = 7', '',
      '[reset.options]', 'disable_vanilla_ai = false', 'max_actions_per_step = 2', 'max_steps = 80',
      'server_option = "keep-option"', 'server_flag = false', '',
      '[reset.options.components."gymcraft:move_to"]', 'speed = 1.5',
      'server_label = "keep-component"', 'server_limit = 9', '',
      '[reset.options.components."vendor:custom"]', 'threshold = 2', 'server_label = "keep-vendor"',
      'tags = ["a", "b"]', '', '[reset.options.components."vendor:custom".nested]', 'x = 1', '',
    ].join("\n"), [
      'task = "PRESERVE_TASK"', 'default_timeout_seconds = 4', 'max_timeout_seconds = 8',
      'max_invalid_retries = 2', 'history_turns = 11', '',
      '[completions]', 'model = "keep-model"', 'api_key = "keep-secret"', '',
      '[render]', 'float_precision = 3', 'feedback_fields = ["gymcraft:world"]',
      'server_label = "keep-render"', '',
    ].join("\n"))
    const before = readWorkspaceSettings(directory, overrides)
    const draft = {
      ...before.explicit,
      max_steps: 90,
      components: {
        ...before.explicit.components,
        "gymcraft:move_to": { ...before.explicit.components["gymcraft:move_to"], speed: 2.5 },
      },
    }
    const saved = saveWorkspaceSettings(directory, overrides, before.revision, draft)
    const environment = readToml(before.environmentPath)
    const llm = readToml(before.llmPath)
    // 未建模顶层选项与自定义组件参数不能被表单保存丢弃。
    assert.equal(environment.reset.options.server_option, "keep-option")
    assert.equal(environment.reset.options.server_flag, false)
    assert.deepEqual(environment.reset.options.components["gymcraft:move_to"], {
      speed: 2.5, server_label: "keep-component", server_limit: 9,
    })
    assert.deepEqual(environment.reset.options.components["vendor:custom"], {
      threshold: 2, server_label: "keep-vendor", tags: ["a", "b"], nested: { x: 1 },
    })
    // LLM 的模型调用配置、历史长度及 render 扩展同样按原语义保留。
    assert.deepEqual(llm.completions, { model: "keep-model", api_key: "keep-secret" })
    assert.equal(llm.history_turns, 11)
    assert.equal(llm.render.server_label, "keep-render")
    assert.equal(saved.values.max_steps, 90)
    assert.equal(saved.values.components["vendor:custom"].threshold, 2)
    assert.notEqual(saved.revision, before.revision)
  })

  await t.test("项目显式字段覆盖全局，读取返回合并后的有效值", t => {
    const directory = temporaryWorkspace(t)
    const overrides = defaultOverrides()
    Object.assign(overrides, {
      address: "global.example:50051", seed: 1, disable_vanilla_ai: false,
      max_actions_per_step: 4, max_steps: 99, task: "GLOBAL_TASK",
      default_timeout_seconds: 2, max_timeout_seconds: 6, max_invalid_retries: 1,
      float_precision: 0, feedback_fields: [],
    })
    overrides.components = {
      ...overrides.components,
      move_to: { ...overrides.components.move_to, speed: 1.25 },
      nearby_blocks: { max_blocks: 30, max_visited: 64 },
    }
    writeProject(directory, [
      '[environment]', 'address = "project.example:50051"', 'entity_uuid = "project-entity"', '',
      '[reset]', 'seed = 9', '',
      '[reset.options]', 'disable_vanilla_ai = true', 'max_actions_per_step = 0', 'max_steps = 33', '',
      '[reset.options.components."gymcraft:move_to"]', 'speed = 3.5', '',
      '[reset.options.components."gymcraft:nearby_blocks"]', 'max_blocks = 6', '',
    ].join("\n"), [
      'task = "PROJECT_TASK"', 'default_timeout_seconds = 8', 'max_timeout_seconds = 12',
      'max_invalid_retries = 5', '',
      '[render]', 'float_precision = 4', 'feedback_fields = ["gymcraft:menu"]', '',
    ].join("\n"))
    const snapshot = readWorkspaceSettings(directory, overrides)
    assert.deepEqual(snapshot.values, {
      ...overrides,
      address: "project.example:50051", seed: 9, disable_vanilla_ai: true,
      max_actions_per_step: 0, max_steps: 33, task: "PROJECT_TASK",
      default_timeout_seconds: 8, max_timeout_seconds: 12, max_invalid_retries: 5,
      float_precision: 4, feedback_fields: ["gymcraft:menu"],
      components: {
        ...overrides.components,
        move_to: { ...overrides.components.move_to, speed: 3.5 },
        nearby_blocks: { ...overrides.components.nearby_blocks, max_blocks: 6 },
      },
    })
    assert.equal(snapshot.explicit.address, "project.example:50051")
    assert.equal(snapshot.explicit.max_steps, 33)
    assert.equal(snapshot.explicit.float_precision, 4)
    assert.equal(snapshot.explicit.components["gymcraft:move_to"].speed, 3.5)
    assert.equal(Object.hasOwn(snapshot.values, "entity_uuid"), false)
  })

  await t.test("移除工作区覆盖会删除稀疏字段并跟随后续全局变更", t => {
    const directory = temporaryWorkspace(t)
    writeProject(directory, [
      '[environment]', 'address = "project.example:50051"', '',
      '[reset.options]', 'max_steps = 30', '',
      '[reset.options.components.move_to]', 'speed = 3.5', 'server_label = "keep"', '',
      '[reset.options.components.custom_only]', 'threshold = 2', '',
    ].join("\n"), 'task = "PROJECT_TASK"\n[render]\nfloat_precision = 4\n')
    const before = readWorkspaceSettings(directory, defaultOverrides())
    const saved = saveWorkspaceSettings(directory, defaultOverrides(), before.revision, {})
    const environment = readToml(before.environmentPath)
    assert.equal(environment.environment.address, undefined)
    assert.equal(environment.reset.options.max_steps, undefined)
    assert.equal(environment.reset.options.components.move_to, undefined)
    assert.equal(environment.reset.options.components.custom_only, undefined)
    const llm = readToml(before.llmPath)
    assert.equal(llm.task, undefined)
    assert.equal(llm.render.float_precision, undefined)
    assert.deepEqual(saved.explicit, {})
    const nextGlobal = { ...defaultOverrides(), address: "next.example:50051", task: "NEXT_GLOBAL", max_steps: 88 }
    const inherited = readWorkspaceSettings(directory, nextGlobal)
    assert.equal(inherited.values.address, "next.example:50051")
    assert.equal(inherited.values.task, "NEXT_GLOBAL")
    assert.equal(inherited.values.max_steps, 88)
  })

  await t.test("读取后外部修改会拒绝旧 revision，且不覆盖任何新内容", t => {
    const directory = temporaryWorkspace(t)
    const environmentText = '[environment]\naddress = "original.example:50051"\n[reset]\nseed = 5\n'
    writeProject(directory, environmentText,
      'task = "ORIGINAL_TASK"\ndefault_timeout_seconds = 3\nmax_timeout_seconds = 7\n')
    const before = readWorkspaceSettings(directory, defaultOverrides())
    const externalText = [
      'task = "EXTERNAL_TASK"', 'default_timeout_seconds = 9', 'max_timeout_seconds = 15',
      'max_invalid_retries = 7', '', '[completions]', 'model = "external-model"', '',
    ].join("\n")
    writeFileSync(before.llmPath, externalText, "utf8")
    assert.throws(
      /** 旧版本保存必须在写文件之前失败。 */
      () => saveWorkspaceSettings(directory, defaultOverrides(), before.revision, {
        ...before.values, address: "stale.example:50051", task: "STALE_TASK",
      }), /外部修改/)
    assert.equal(readFileSync(before.environmentPath, "utf8"), environmentText)
    assert.equal(readFileSync(before.llmPath, "utf8"), externalText)
  })

  await t.test("Overrides 类型与 Config 架构均不包含 entity_uuid", () => {
    assert.equal(Object.hasOwn(Config.dict.overrides.dict, "entity_uuid"), false)
    assert.equal(Object.hasOwn(defaultOverrides(), "entity_uuid"), false)
    checkOverridesType()
  })
})
