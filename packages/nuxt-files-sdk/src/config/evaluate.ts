import { readFileSync, realpathSync } from 'node:fs'
import { dirname, extname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { Jiti, ModuleCache, TransformOptions } from 'jiti'

// The public transform callback accepts Babel plugins. Keep this structural subset
// local rather than depending on Jiti's private Babel bundle or a hoisted package.
interface SourceNode {
    type: string
    name?: string
    value?: unknown
    source?: SourceNode
    callee?: SourceNode
    arguments?: SourceNode[]
    importKind?: string
    exportKind?: string
    specifiers?: Array<{ importKind?: string; exportKind?: string }>
}
interface SourcePath {
    node: SourceNode
    parentPath?: SourcePath
    scope: { getBinding(name: string): unknown }
    replaceWith(node: SourceNode): void
    skip(): void
    traverse(visitors: Record<string, (path: SourcePath) => void>): void
}
interface SourceTypes {
    stringLiteral(value: string): SourceNode
    identifier(value: string): SourceNode
    callExpression(callee: SourceNode, args: SourceNode[]): SourceNode
    memberExpression(object: SourceNode, property: SourceNode): SourceNode
}

interface ConfigEvaluatorOptions {
    alias: Record<string, string>
    nativeRoots: string[]
    onSource?: ((filename: string) => void) | undefined
}

const normalize = (path: string) => {
    const normalized = path.replaceAll('\\', '/').replace(/\/$/u, '')
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

const canonical = (path: string) => {
    try {
        return normalize(realpathSync(path))
    } catch {
        return normalize(resolve(path))
    }
}

/** Create one fresh source graph per config load, retaining Jiti's resolver and compiler. */
export const createFilesConfigEvaluator = async ({ alias, nativeRoots, onSource }: ConfigEvaluatorOptions) => {
    const { createJiti } = await import('jiti')
    const cache: ModuleCache = Object.create(null)
    const virtualModules: Record<string, unknown> = Object.create(null)
    const instances = new Map<string, Jiti>()
    const requires = new Map<string, Jiti>()
    const pending = new Map<string, Promise<unknown>>()
    const results = new Map<string, unknown>()
    const failures = new Map<string, unknown>()
    const dependencies = new Map<string, Set<string>>()
    const cacheKeys = new Map<string, string>()
    const bridgeId = 'nuxt-files-sdk:config-source-bridge'
    const roots = nativeRoots.map(normalize)
    const aliasKeys = Object.keys(alias)
    const canonicalPaths = new Map<string, string>()
    const canonicalPath = (path: string) => {
        let resolved = canonicalPaths.get(path)
        if (resolved === undefined) {
            resolved = canonical(path)
            canonicalPaths.set(path, resolved)
        }
        return resolved
    }
    const sourceSpecifier = (id: string) =>
        id.startsWith('.') ||
        isAbsolute(id) ||
        id.startsWith('file:') ||
        aliasKeys.some((key) => (key.endsWith('/') ? id.startsWith(key) : id === key || id.startsWith(`${key}/`)))
    const sourceFile = (id: string, filename: string) => {
        if (!sourceSpecifier(id)) return false
        const normalized = normalize(filename)
        return !roots.some((root) => normalized === root || normalized.startsWith(`${root}/`))
    }

    const callBridge = (types: SourceTypes, method: string, args: SourceNode[]) =>
        types.callExpression(
            types.memberExpression(
                types.callExpression(types.identifier('require'), [types.stringLiteral(bridgeId)]),
                types.identifier(method),
            ),
            args,
        )

    const rewriteImports =
        (opts: TransformOptions) =>
        ({ types }: { types: SourceTypes }) => ({
            visitor: {
                Program: {
                    enter(path: SourcePath) {
                        const origin = opts.filename
                        if (!origin) throw new Error('Files config source has no filename.')
                        const rewriteStatic = ({ node }: SourcePath) => {
                            const typeOnlySpecifiers =
                                Array.isArray(node.specifiers) &&
                                node.specifiers.length > 0 &&
                                node.specifiers.every(
                                    (specifier) => specifier.importKind === 'type' || specifier.exportKind === 'type',
                                )
                            if (
                                typeof node.source?.value === 'string' &&
                                node.importKind !== 'type' &&
                                node.exportKind !== 'type' &&
                                !typeOnlySpecifiers
                            )
                                node.source.value = virtualize(node.source.value, origin, !!opts.async)
                        }
                        path.traverse({
                            ImportDeclaration: rewriteStatic,
                            ExportNamedDeclaration: rewriteStatic,
                            ExportAllDeclaration: rewriteStatic,
                            CallExpression(reference) {
                                const argument = reference.node.arguments?.[0]
                                if (reference.node.callee?.type === 'Import' && argument)
                                    reference.replaceWith(
                                        callBridge(types, 'importFrom', [argument, types.stringLiteral(origin)]),
                                    )
                            },
                            ReferencedIdentifier(reference) {
                                if (reference.node.name !== 'require' || reference.scope.getBinding('require')) return
                                const parent = reference.parentPath?.node
                                if (
                                    parent?.type === 'CallExpression' &&
                                    parent.callee === reference.node &&
                                    parent.arguments?.[0]?.value === bridgeId
                                )
                                    return
                                reference.replaceWith(callBridge(types, 'requireFor', [types.stringLiteral(origin)]))
                                reference.skip()
                            },
                        })
                    },
                },
            },
        })

    function instance(filename: string): Jiti {
        const key = normalize(dirname(filename))
        const existing = instances.get(key)
        if (existing) return existing
        const jiti = createJiti(filename, {
            alias,
            virtualModules,
            interopDefault: true,
            moduleCache: false,
            tryNative: false,
            nativeModules: ['files-sdk'],
            // The transform registers virtual entries for this graph; an old transform
            // cache cannot recreate those getters in a new evaluation.
            fsCache: false,
        })
        const transform = jiti.options.transform
        if (!transform) throw new Error('Jiti has no source transformer.')
        jiti.options.transform = (opts) =>
            transform({
                ...opts,
                babel: { ...opts.babel, plugins: [...(opts.babel?.plugins ?? []), rewriteImports(opts)] },
            })
        instances.set(key, jiti)
        return jiti
    }

    function virtualize(id: string, origin: string, async: boolean): string {
        if (!sourceSpecifier(id)) return id
        const key = `${bridgeId}:${async}:${JSON.stringify([origin, id])}`
        if (!(key in virtualModules))
            Object.defineProperty(virtualModules, key, {
                enumerable: true,
                get: () => (async ? importFrom(id, origin) : requireFrom(id, origin)),
            })
        return key
    }

    function reaches(from: string, target: string, visited = new Set<string>()): boolean {
        if (from === target) return true
        if (visited.has(from)) return false
        visited.add(from)
        return [...(dependencies.get(from) ?? [])].some((next) => reaches(next, target, visited))
    }

    function evaluate(filename: string, async: boolean, source?: string): unknown {
        const key = canonicalPath(filename)
        if (failures.has(key)) throw failures.get(key)
        if (results.has(key)) return results.get(key)
        if (!async && pending.has(key)) {
            throw new Error(`Cannot synchronously require "${filename}" while it is being imported asynchronously.`)
        }
        // Jiti inserts its real Module into this public cache before running the code.
        // Synchronous requires and circular imports retain its partial-export behavior.
        const cachedFilename = cacheKeys.get(key) ?? filename
        if (cache[cachedFilename]) return cache[cachedFilename].exports
        try {
            onSource?.(filename)
            cacheKeys.set(key, filename)
            const result = instance(filename).evalModule(source ?? readFileSync(filename, 'utf8'), {
                filename,
                async,
                forceTranspile: true,
                cache,
            })
            if (!async) {
                results.set(key, result)
                return result
            }
            const completion = Promise.resolve(result).then(
                (value) => {
                    results.set(key, value)
                    pending.delete(key)
                    return value
                },
                (error: unknown) => {
                    failures.set(key, error)
                    pending.delete(key)
                    throw error
                },
            )
            pending.set(key, completion)
            return completion
        } catch (error) {
            failures.set(key, error)
            throw error
        }
    }

    async function importFrom(id: string, origin: string): Promise<unknown> {
        const jiti = instance(origin)
        const url = jiti.esmResolve(id)
        if (!url.startsWith('file:')) return jiti.import(id)
        const filename = fileURLToPath(url)
        if (!sourceFile(id, filename)) return jiti.import(id)
        if (!/^\.[cm]?[jt]sx?$/u.test(extname(filename))) {
            onSource?.(filename)
            return jiti.import(id)
        }
        const originKey = canonicalPath(origin)
        const targetKey = canonicalPath(filename)
        const circular = reaches(targetKey, originKey)
        const edges = dependencies.get(originKey) ?? new Set<string>()
        edges.add(targetKey)
        dependencies.set(originKey, edges)
        // Await another import's evaluation unless that would deadlock a cycle.
        return (!circular && pending.get(targetKey)) || evaluate(filename, true)
    }

    function requireFrom(id: string, origin: string): unknown {
        const jiti = instance(origin)
        const filename = jiti.resolve(id)
        if (!sourceFile(id, filename)) return jiti(id)
        if (!/^\.[cm]?[jt]sx?$/u.test(extname(filename))) {
            onSource?.(filename)
            return jiti(id)
        }
        return evaluate(filename, false)
    }

    function requireFor(origin: string): Jiti {
        const key = normalize(origin)
        const existing = requires.get(key)
        if (existing) return existing
        // Preserve resolve/cache/extensions/main and captured require aliases.
        const wrapped = new Proxy(instance(origin), {
            apply: (_target, _this, args: [string]) => requireFrom(args[0], origin),
        })
        requires.set(key, wrapped)
        return wrapped
    }

    virtualModules[bridgeId] = { importFrom, requireFor }
    return async (filename: string, source?: string): Promise<unknown> => evaluate(filename, true, source)
}
