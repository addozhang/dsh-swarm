import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { defineConfig } from 'tsdown'

/** Minimal `?raw` loader for CSS strings without requiring `@tsdown/css`. */
const rawAsset = {
  name: 'raw-asset',
  resolveId(source: string, importer?: string) {
    if (!source.endsWith('?raw') || !importer) return undefined
    return resolve(dirname(importer), source)
  },
  load(id: string) {
    if (!id.endsWith('?raw')) return undefined
    const realPath = id.slice(0, -4)
    return {
      code: `export default ${JSON.stringify(readFileSync(realPath, 'utf8'))}`,
      moduleType: 'js' as const,
    }
  },
}

/**
 * Exact `PLATFORM_MODULES` exposed by DSH Web Shell (`packages/client/web/src/platform.ts`).
 * Externalizing ONLY this set guarantees zero missing-module errors in DSH's browser module table.
 */
const DSH_PLATFORM_MODULES = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@tanstack/react-virtual',
  '@deepseek-ai/cordis',
  'zod',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]

export default defineConfig([
  {
    entry: {
      index: 'src/index.ts',
      'agent-router': 'src/agent-router-entry.ts',
    },
    outDir: 'lib',
    format: 'esm',
    fixedExtension: false,
    platform: 'node',
    target: 'es2024',
    dts: true,
    clean: false,
    deps: {
      neverBundle: [/^@deepseek-ai\//, /^node:/, '@agentclientprotocol/sdk', 'ws', 'zod'],
    },
  },
  {
    entry: { 'board-mcp-stdio': 'src/board-mcp-stdio-entry.ts' },
    outDir: 'lib',
    format: 'esm',
    fixedExtension: false,
    platform: 'node',
    target: 'es2024',
    dts: false,
    clean: false,
    deps: {
      neverBundle: [/^node:/],
    },
  },
  {
    entry: { 'pi-board-ext': 'src/pi-board-ext-entry.ts' },
    outDir: 'lib',
    format: 'esm',
    fixedExtension: false,
    platform: 'node',
    target: 'es2024',
    dts: false,
    clean: false,
    deps: {
      neverBundle: [/^node:/],
    },
  },
  {
    entry: { client: 'src/client/index.tsx' },
    outDir: 'lib',
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    dts: false,
    clean: false,
    plugins: [rawAsset],
    deps: {
      neverBundle: DSH_PLATFORM_MODULES,
    },
    outputOptions: {
      entryFileNames: 'client.js',
      banner: 'window.__ModuleLoader__.load({ id: "dsh-swarm", factory: (require) => {',
      intro: 'var module = { exports: {} }; var exports = module.exports;',
      footer: 'return module.exports; } });',
    },
  },
])
