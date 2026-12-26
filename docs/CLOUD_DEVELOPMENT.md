# 开发环境

## 安装与构建

[.nvmrc](../.nvmrc) 指定 Node.js 24.19.0，[package.json](../package.json) 指定 npm 11.9.0。环境准备阶段在仓库根目录运行 `npm ci`，按锁文件安装开发依赖。安装需要访问依赖源，开发范围与模型验收约束见[开发约定](../AGENTS.md)。

`package.json` 的 `dependencies` 为空。开发依赖包括 Obsidian 类型、TypeScript、esbuild、ESLint、Vitest 和 happy-dom。锁文件仍有旧依赖记录，插件运行时使用宿主 API 和 Node 内置模块。

`npm run dev` 启动 esbuild 监听，生成带内联源码映射的 `main.js`。

## 检查

按改动分层选择检查：

- **增量修改**：优先运行 `npm run check`（改动测试时加 `npm run check:test`）与对应模块的定向单测（例如 `npm test -- src/workflows/workflows.test.ts`），避免每次小改动后反复执行全量 `npm run build` 与全套 Vitest。
- **里程碑交付 / 真机验收前**：执行一次完整的插件检查与生产构建：

```sh
npm run check
npm run check:test
npm run lint
npm test
npm run build
node --check main.js
```

- `check` 用 TypeScript 检查 `main.ts` 和 `src/` 中的生产源码。`check:test` 按 [tsconfig.test.json](../tsconfig.test.json) 检查测试、模拟宿主与 Vitest 配置。`lint` 用 ESLint 检查 `src/` 和 `main.ts`。
- `npm test` 执行一次 Vitest。六个套件分别是 [runtime](../src/runtime.test.ts)、[content](../src/content/content.test.ts)、[llm](../src/llm/llm.test.ts)、[storage](../src/storage/storage.test.ts)、[workflows](../src/workflows/workflows.test.ts) 和 [views](../src/views/views.test.ts)。[Vitest 配置](../vitest.config.ts) 使用 happy-dom 和 [Obsidian 模拟模块](../__mocks__/obsidian.ts)。另可用 `npm run test:watch`、`npm run test:ui` 和 `npm run test:coverage` 监听改动、打开测试界面或收集覆盖率。
- `build` 先执行 `check`，再调用 [esbuild 配置](../esbuild.config.mjs) 的生产模式，把 `main.ts` 打包为压缩的 CommonJS 文件 `main.js`，目标为 ES2022。`node --check main.js` 检查产物语法。真实宿主加载、文件写入及模型链路见 [Obsidian 验收](OBSIDIAN_UI_TESTING.md)。

脚本级测试由 Node 单独执行，例如 `node --test scripts/diagnose-host-transport.node-test.mjs`。提示词导出命令 `npm run prompts:generate` 和对应的 Node 测试依赖 [导出入口](../scripts/prompt-export-runtime.ts)，其中多个源码导入路径已失效，当前无法完成导出。

## 同步到本机笔记库

本机仓库已位于目标插件目录时，直接运行 `npm run build`。从独立工作树部署到另一个目录时，先按[验收准备](OBSIDIAN_UI_TESTING.md#环境与重载)核对目标库和任务状态。云端构建产物留在云端仓库。

```sh
npm run sync:vault -- --vault "C:/path/to/vault"
```

也可用环境变量 `CR_OBSIDIAN_VAULT` 指定库路径。[同步脚本](../scripts/sync-vault.mjs) 默认先构建，再把 `main.js`、`manifest.json`、`styles.css` 和完整 `prompts/` 复制到库内的 `.obsidian/plugins/obsidian-cognitive-razor/`。脚本会覆盖同名模板并移除目标模板目录独有的文件，有定制时先另存。已有构建可加 `--skip-build`，只同步文件可加 `--no-reload`。核对输出中的文件校验结果和[重载状态](DESIGN.md#构建与同步)。

## 发行

`npm run prepare-release` 执行生产构建。发行包内容见[安装说明](../README.md#安装)，另附 `LICENSE`。发行前核对 `package.json`、`package-lock.json`、`manifest.json` 与 `versions.json` 的版本。提交描述使用英文，推送与发布按[开发约定](../AGENTS.md)执行。
