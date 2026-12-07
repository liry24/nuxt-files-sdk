import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

import { afterAll, expect, test } from 'vite-plus/test'

import { loadFilesConfig } from '../../packages/nuxt-files-sdk/src/config/load'
import { mergeFilesConfig } from '../../packages/nuxt-files-sdk/src/config/merge'
import { prepareFilesConfig } from '../../packages/nuxt-files-sdk/src/config/prepare'
import { pruneFilesConfigSource } from '../../packages/nuxt-files-sdk/src/config/prune'
import { normalizeFilesConfig } from '../../packages/nuxt-files-sdk/src/runtime/normalize'

const directories: string[] = []
const customAdapter = () => ({})
afterAll(() => Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true }))))
const load = async (source: string, environments: string[]) => {
    const directory = await mkdtemp(resolve(tmpdir(), 'files-env-'))
    directories.push(directory)
    const configPath = resolve(directory, 'files.config.mjs')
    await writeFile(configPath, source)
    return loadFilesConfig({ configPath, environments })
}

test('c12 selects base, built-in, custom, and ordered prerender environments', async () => {
    const source = `export default {
      storage: { adapter: 'memory', prefix: 'base' },
      $development: { storage: { adapter: 'fs', config: { root: 'dev' } } },
      $production: { storage: { adapter: 'fs', config: { root: 'production' } } },
      $test: { storage: { adapter: 'memory', prefix: 'test' } },
      $prerender: { storage: { config: { root: 'prerender' } } },
      $env: { staging: { storage: { adapter: 'memory', prefix: 'staging' } } },
    }`
    expect((await load(source, []))!.storage).toMatchObject({ adapter: 'memory', prefix: 'base' })
    expect((await load(source, ['development']))!.storage).toMatchObject({ adapter: 'fs', config: { root: 'dev' } })
    expect((await load(source, ['production']))!.storage).toMatchObject({
        adapter: 'fs',
        config: { root: 'production' },
    })
    expect((await load(source, ['test']))!.storage).toMatchObject({ adapter: 'memory', prefix: 'test' })
    expect((await load(source, ['staging']))!.storage).toMatchObject({ adapter: 'memory', prefix: 'staging' })
    expect((await load(source, ['production', 'prerender']))!.storage).toMatchObject({
        adapter: 'fs',
        config: { root: 'prerender' },
    })
})

test('provider switches discard old config; common options inherit and arrays replace', () => {
    const oldPlugin = { name: 'old' }
    const newPlugin = { name: 'new' }
    const base = {
        storage: {
            adapter: 'r2',
            config: { bucket: 'files', endpoint: 'https://example.com' },
            prefix: 'uploads',
            plugins: [oldPlugin],
        },
        routes: [{ path: '/files', operations: ['list'] }],
    }
    const switched = mergeFilesConfig(
        {
            storage: { adapter: 'fs', config: { root: '.data' }, plugins: [newPlugin] },
            routes: [{ path: '/files', operations: ['list', 'upload'] }],
        },
        base,
    )
    expect(switched.storage).toEqual({
        adapter: 'fs',
        config: { root: '.data' },
        prefix: 'uploads',
        plugins: [newPlugin],
    })
    expect(switched.routes).toEqual([{ path: '/files', operations: ['list', 'upload'] }])
    expect(mergeFilesConfig({ storage: { adapter: 'r2', config: { bucket: 'staging' } } }, base).storage).toMatchObject(
        {
            adapter: 'r2',
            config: { bucket: 'staging', endpoint: 'https://example.com' },
            plugins: [oldPlugin],
        },
    )
})

test('provider option fields named adapter do not replace nested config', () => {
    const storage = { adapter: customAdapter, config: { adapter: 'before', config: { keep: true } } }
    expect(mergeFilesConfig({ storage: { config: { adapter: 'after' } } }, { storage }).storage).toEqual({
        adapter: customAdapter,
        config: { adapter: 'after', config: { keep: true } },
    })
})

test.each(['config', 'adapter'])('provider switches still replace config in a storage named %s', (name) => {
    const base = { storage: { [name]: { adapter: 'r2', config: { bucket: 'old' }, prefix: 'keep' } } }
    expect(mergeFilesConfig({ storage: { [name]: { adapter: 'fs', config: { root: '.' } } } }, base).storage).toEqual({
        [name]: { adapter: 'fs', config: { root: '.' }, prefix: 'keep' },
    })
})

test('named environments override one storage and add environment-only names', async () => {
    const config = (await load(
        `export default {
      storage: { uploads: { adapter: 'memory' }, archive: { adapter: 'memory' } },
      $development: { storage: { uploads: { adapter: 'fs', config: { root: 'uploads' } }, debug: { adapter: 'memory' } } },
    }`,
        ['development'],
    ))!
    expect([...normalizeFilesConfig(config).keys()]).toEqual(['uploads', 'archive', 'debug'])
    expect(config.storage).toMatchObject({
        uploads: { adapter: 'fs', config: { root: 'uploads' } },
        archive: { adapter: 'memory' },
        debug: { adapter: 'memory' },
    })
    const only = (await load(`export default { $test: { storage: { debug: { adapter: 'memory' } } } }`, ['test']))!
    expect([...normalizeFilesConfig(only).keys()]).toEqual(['debug'])
    await expect(
        load(`export default { $test: { storage: { adapter: 'memory' } } }`, ['production']),
    ).resolves.toBeUndefined()
    await expect(
        load(`export default { $env: { staging: { storage: { adapter: 'memory' } } } }`, ['production']),
    ).resolves.toBeUndefined()
    await expect(load(`export default {}`, ['production'])).resolves.toBeUndefined()
    await expect(
        load(`export default { storage: {}, $test: { storage: { adapter: 'memory' } } }`, ['production']),
    ).resolves.toBeUndefined()
})

test('direct and named overrides merge before the next environment, matching generated runtime resolution', async () => {
    const raw = {
        storage: { uploads: { adapter: 'r2', config: { bucket: 'base' }, prefix: 'base', plugins: [] } },
        $production: { storage: { uploads: { config: { bucket: 'production' } }, archive: { adapter: 'memory' } } },
        $env: {
            production: { storage: { uploads: { prefix: 'production' } } },
            prerender: { storage: { uploads: { config: { root: 'named' } } } },
        },
        $prerender: { storage: { uploads: { adapter: 'fs', config: { root: 'direct' } } } },
    }
    const config = await load(`export default ${JSON.stringify(raw)}`, ['production', 'prerender'])
    const runtime = mergeFilesConfig(raw.$env.prerender, raw.$prerender, raw.$env.production, raw.$production, raw)
    expect(config!.storage).toEqual(runtime.storage)
    expect(config!.storage).toEqual({
        uploads: { adapter: 'fs', config: { root: 'named' }, prefix: 'production', plugins: [] },
        archive: { adapter: 'memory' },
    })
    expect(Object.keys(config!)).toEqual(['storage'])
})

test('auto-import injection works and provider resolvers remain lazy', async () => {
    const directory = await mkdtemp(resolve(tmpdir(), 'files-import-'))
    directories.push(directory)
    const configPath = resolve(directory, 'files.config.ts')
    await writeFile(
        configPath,
        `export default defineFilesConfig({ storage: { adapter: 'fs', config: () => { throw new Error('eager') } } })`,
    )
    const config = await loadFilesConfig({
        configPath,
        environments: ['development'],
        injectImports: async (source) => ({ code: `const defineFilesConfig = (value) => value\n${source}` }),
    })
    expect(typeof (config!.storage as { config: unknown }).config).toBe('function')
})

test('generated config source excludes inactive environment literals', () => {
    const source = `// 😀\nimport { versioning } from './plugins'\nconst files = (({ storage: { adapter: 'memory' }, $production: { storage: { adapter: 'memory', prefix: 'production' } }, $development: { storage: { adapter: 'fs', config: { root: 'DEV_SECRET' } } }, $env: { staging: { storage: { adapter: 'memory', prefix: 'staging' } }, preview: { storage: { adapter: 'memory', prefix: 'PREVIEW_SECRET' } } } } as const) satisfies object)\nexport default files`
    const selected = pruneFilesConfigSource(source, 'E:/project/files.config.ts', ['production', 'staging'])
    expect(selected).not.toContain('DEV_SECRET')
    expect(selected).not.toContain('PREVIEW_SECRET')
    expect(selected).toContain("prefix: 'production'")
    expect(selected).toContain("prefix: 'staging'")
    expect(selected).toContain('E:/project/plugins')
})

test('generated config source rejects parser errors', () => {
    expect(() => pruneFilesConfigSource('export default { storage:', 'files.config.ts', [])).toThrow(
        expect.objectContaining({ code: 'NUXT_FILES_CONFIG_SOURCE' }),
    )
})

test.each([
    'export default defineFilesConfig(config)',
    'const files = defineFilesConfig(config); export default files',
    'const files = config; export default defineFilesConfig(files)',
    'const files = config; export default files',
])('prunes static configuration through helper and identifier wrappers: %s', (declaration) => {
    const literal = "{ storage: { adapter: 'memory' }, $development: { storage: { prefix: 'inactive' } } }"
    const source = declaration.replace('config', literal)
    const selected = pruneFilesConfigSource(source, 'files.config.ts', ['production'])
    expect(selected).toContain("adapter: 'memory'")
    expect(selected).not.toContain('inactive')
})

test('rejects spread and dynamic keys inside $env while resolving static template keys', () => {
    const withStaticTemplate =
        "export default { storage: { adapter: 'memory' }, $env: { [`staging`]: { storage: { prefix: 'staging' } }, [`preview`]: { storage: { prefix: 'PREVIEW_SECRET' } } } }"
    const selected = pruneFilesConfigSource(withStaticTemplate, 'files.config.ts', ['staging'])
    expect(selected).toContain("prefix: 'staging'")
    expect(selected).not.toContain('PREVIEW_SECRET')

    const withSpread =
        "const shared = { staging: { storage: { prefix: 'staging' } } }\nexport default { storage: { adapter: 'memory' }, $env: { ...shared } }"
    expect(() => pruneFilesConfigSource(withSpread, 'files.config.ts', ['staging'])).toThrow(
        expect.objectContaining({ code: 'NUXT_FILES_CONFIG_SOURCE' }),
    )

    const withDynamicKey =
        "const envName = 'staging'\nexport default { storage: { adapter: 'memory' }, $env: { [envName]: { storage: { prefix: 'staging' } } } }"
    expect(() => pruneFilesConfigSource(withDynamicKey, 'files.config.ts', ['staging'])).toThrow(
        expect.objectContaining({ code: 'NUXT_FILES_CONFIG_SOURCE' }),
    )
})

test('rejects root spread and dynamic keys during pruning while pruning static template keys', () => {
    const withStaticTemplate =
        "export default { storage: { adapter: 'memory' }, [`$development`]: { storage: { config: { root: 'DEV_SECRET' } } } }"
    const selected = pruneFilesConfigSource(withStaticTemplate, 'files.config.ts', ['production'])
    expect(selected).not.toContain('DEV_SECRET')

    const withRootSpread =
        "const devOnly = { $development: { storage: { config: { root: 'DEV_SECRET' } } } }\nexport default { storage: { adapter: 'memory' }, ...devOnly }"
    expect(() => pruneFilesConfigSource(withRootSpread, 'files.config.ts', ['production'])).toThrow(
        expect.objectContaining({ code: 'NUXT_FILES_CONFIG_SOURCE' }),
    )

    const withDynamicRootKey =
        "const key = '$development'\nexport default { storage: { adapter: 'memory' }, [key]: { storage: { config: { root: 'DEV_SECRET' } } } }"
    expect(() => pruneFilesConfigSource(withDynamicRootKey, 'files.config.ts', ['production'])).toThrow(
        expect.objectContaining({ code: 'NUXT_FILES_CONFIG_SOURCE' }),
    )
})

test.each([
    ['files.config.ts', 'export const config = LITERAL; export default config'],
    ['files.config.ts', 'const config = LITERAL; export { config as default }'],
    ['files.config.ts', 'const base = LITERAL; const config = base; export default config'],
    ['files.config.ts', 'export default (LITERAL)!'],
    ['files.config.ts', 'export default <const>LITERAL'],
    ['files.config.cjs', 'module.exports = LITERAL'],
])('prunes static configuration across export forms and TS wrappers: %s (%s)', (filename, template) => {
    const literal = "{ storage: { adapter: 'memory' }, $development: { storage: { prefix: 'DEV_SECRET' } } }"
    const selected = pruneFilesConfigSource(template.replace('LITERAL', literal), filename, ['production'])
    expect(selected).toContain("adapter: 'memory'")
    expect(selected).not.toContain('DEV_SECRET')
})

test('rejects arbitrary call expressions that are not defineFilesConfig', () => {
    const source =
        "export default Object.assign({ storage: { adapter: 'memory' } }, { $development: { storage: { prefix: 'DEV_SECRET' } } })"
    expect(() => pruneFilesConfigSource(source, 'files.config.ts', ['production'])).toThrow(
        expect.objectContaining({ code: 'NUXT_FILES_CONFIG_SOURCE' }),
    )
})

test('preserves non-plain objects such as URL, Date, RegExp, and class instances during merge', () => {
    class CustomClient {
        readonly name: string
        constructor(name: string) {
            this.name = name
        }
        describe() {
            return `client:${this.name}`
        }
    }
    const baseClient = new CustomClient('base')
    const devClient = new CustomClient('dev')
    const baseUrl = new URL('https://base.example.test')
    const devUrl = new URL('https://dev.example.test')
    const baseDate = new Date('2025-01-01T00:00:00.000Z')
    const devDate = new Date('2026-01-01T00:00:00.000Z')
    const basePattern = /^base/u
    const devPattern = /^dev/u

    const merged = mergeFilesConfig(
        { storage: { config: { endpoint: devUrl, created: devDate, pattern: devPattern, client: devClient } } },
        {
            storage: {
                adapter: 's3',
                config: { endpoint: baseUrl, created: baseDate, pattern: basePattern, client: baseClient, keep: true },
            },
        },
    )
    const config = (merged.storage as { config: Record<string, unknown> }).config
    expect(config.endpoint).toBe(devUrl)
    expect((config.endpoint as URL).href).toBe('https://dev.example.test/')
    expect(config.created).toBe(devDate)
    expect((config.created as Date).toISOString()).toBe('2026-01-01T00:00:00.000Z')
    expect(config.pattern).toBe(devPattern)
    expect(config.client).toBe(devClient)
    expect((config.client as CustomClient).describe()).toBe('client:dev')
    expect(config.keep).toBe(true)
})

test('handles storage shape switches, explicit undefined adapter, prototype keys, and env name safely', () => {
    const singleToNamed = mergeFilesConfig(
        { storage: { uploads: { adapter: 'memory' } } },
        { storage: { adapter: 'fs', config: { root: '.data' } } },
    )
    expect(singleToNamed.storage).toEqual({ uploads: { adapter: 'memory' } })
    expect([...normalizeFilesConfig(singleToNamed).keys()]).toEqual(['uploads'])

    const namedToSingle = mergeFilesConfig(
        { storage: { adapter: 'memory' } },
        { storage: { uploads: { adapter: 'r2', config: { bucket: 'prod' } } } },
    )
    expect(namedToSingle.storage).toEqual({ adapter: 'memory' })
    expect([...normalizeFilesConfig(namedToSingle).keys()]).toEqual([undefined])

    const undefinedAdapter = mergeFilesConfig(
        { storage: { adapter: undefined, prefix: 'dev' } },
        { storage: { adapter: 'fs', config: { root: '.data' } } },
    )
    expect(undefinedAdapter.storage).toEqual({ adapter: 'fs', config: { root: '.data' }, prefix: 'dev' })

    const inheritedKey = mergeFilesConfig(
        { storage: { toString: undefined } },
        { storage: { uploads: { adapter: 'memory' } } },
    )
    expect(Object.hasOwn(inheritedKey.storage as object, 'toString')).toBe(false)
    expect([...normalizeFilesConfig(inheritedKey).keys()]).toEqual(['uploads'])

    const protoPayload = JSON.parse('{"storage":{"__proto__":{"polluted":true}}}') as Record<string, unknown>
    const safeMerged = mergeFilesConfig(protoPayload, { storage: { adapter: 'memory' } })
    expect((safeMerged.storage as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.getPrototypeOf(safeMerged.storage)).toBe(Object.prototype)
})

test('does not merge the $env container itself when environment name is "env"', async () => {
    const config = await load(
        `export default {
      storage: { adapter: 'memory' },
      $env: { staging: { storage: { adapter: 'fs', config: { root: 's' } } } },
    }`,
        ['env'],
    )
    expect(config).toEqual({ storage: { adapter: 'memory' } })
})

test('validates environment storage strictly, recognizes custom $<name> branches, and distinguishes CJS default property', async () => {
    let unconfiguredCalls = 0
    const directory = await mkdtemp(resolve(tmpdir(), 'files-load-'))
    directories.push(directory)

    const invalidBranchPath = resolve(directory, 'invalid-branch.mjs')
    await writeFile(invalidBranchPath, 'export default { $test: { storage: false } }')
    await expect(
        loadFilesConfig({
            configPath: invalidBranchPath,
            environments: ['production'],
            onUnconfigured: () => {
                unconfiguredCalls++
            },
        }),
    ).resolves.toBeUndefined()
    expect(unconfiguredCalls).toBe(1)

    const customBranchPath = resolve(directory, 'custom-branch.mjs')
    await writeFile(customBranchPath, "export default { $staging: { storage: { adapter: 'memory' } } }")
    await expect(
        loadFilesConfig({
            configPath: customBranchPath,
            environments: ['production'],
            onUnconfigured: () => {
                unconfiguredCalls++
            },
        }),
    ).resolves.toBeUndefined()
    expect(unconfiguredCalls).toBe(1)

    const cjsDefaultKeyPath = resolve(directory, 'cjs-default.cjs')
    await writeFile(cjsDefaultKeyPath, "module.exports = { default: 'blob', storage: { blob: { adapter: 'memory' } } }")
    const cjsLoaded = await loadFilesConfig({ configPath: cjsDefaultKeyPath, environments: ['production'] })
    expect(cjsLoaded?.storage).toEqual({ blob: { adapter: 'memory' } })

    const namedOnlyEsmPath = resolve(directory, 'named-only.mjs')
    await writeFile(namedOnlyEsmPath, "export const storage = { adapter: 'memory' }")
    await expect(loadFilesConfig({ configPath: namedOnlyEsmPath, environments: ['production'] })).rejects.toThrow(
        expect.objectContaining({ code: 'NUXT_FILES_INVALID_CONFIG' }),
    )
})

test('prepareFilesConfig honors provided source without reading from disk', async () => {
    const directory = await mkdtemp(resolve(tmpdir(), 'files-prepare-source-'))
    directories.push(directory)
    const missingPath = resolve(directory, 'virtual.files.config.ts')
    const prepared = await prepareFilesConfig({
        configPath: missingPath,
        environments: ['production'],
        source: "export default { storage: { adapter: 'memory', prefix: 'inline' } }",
    })
    expect(prepared?.adapters).toEqual(['memory'])
    expect(prepared?.source).toContain("prefix: 'inline'")
})

test('pruneFilesConfigSource rewrites active dynamic relative imports without clobbering pruned branches', () => {
    const source = `export default {
    storage: { adapter: 'memory' },
    routes: [{ path: '/api/files', authorize: async () => (await import('./auth')).check() }],
    $development: { routes: [{ path: '/dev', authorize: async () => (await import('./dev-auth')).check() }] },
}`
    const selected = pruneFilesConfigSource(source, 'E:/project/files.config.ts', ['production'])
    expect(selected).toContain('E:/project/auth')
    expect(selected).not.toContain('dev-auth')
})
