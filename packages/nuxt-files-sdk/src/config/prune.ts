import { dirname, resolve } from 'node:path'

import { parseSync, type Directive, type Node, type ObjectPropertyKind, type Statement } from 'oxc-parser'

import { diagnostics } from '../diagnostics'
import { isObject } from '../runtime/normalize'

const unwrap = (node: Node): Node =>
    node.type === 'TSAsExpression' ||
    node.type === 'TSSatisfiesExpression' ||
    node.type === 'TSNonNullExpression' ||
    node.type === 'TSTypeAssertion' ||
    node.type === 'ParenthesizedExpression'
        ? unwrap(node.expression)
        : node

const unwrapHelperCall = (node: Node): Node | undefined => {
    if (node.type !== 'CallExpression') return undefined
    const callee = unwrap(node.callee)
    if (callee.type !== 'Identifier' || callee.name !== 'defineFilesConfig') return undefined
    const first = node.arguments[0]
    if (!first || first.type === 'SpreadElement') return undefined
    return unwrap(first)
}

const findExportedExpression = (body: (Directive | Statement)[]): Node | undefined => {
    const defaultExport = body.find((node) => node.type === 'ExportDefaultDeclaration')
    if (defaultExport) return defaultExport.declaration
    for (const node of body) {
        if (node.type === 'ExportNamedDeclaration' && !node.source) {
            const specifier = node.specifiers.find((item) =>
                item.exported.type === 'Identifier'
                    ? item.exported.name === 'default'
                    : item.exported.value === 'default',
            )
            if (specifier) return specifier.local
        }
        if (
            node.type === 'ExpressionStatement' &&
            node.expression.type === 'AssignmentExpression' &&
            node.expression.operator === '=' &&
            node.expression.left.type === 'MemberExpression' &&
            !node.expression.left.computed &&
            node.expression.left.object.type === 'Identifier' &&
            node.expression.left.object.name === 'module' &&
            node.expression.left.property.type === 'Identifier' &&
            node.expression.left.property.name === 'exports'
        ) {
            return node.expression.right
        }
    }
    return undefined
}

const resolveRootObject = (body: (Directive | Statement)[], initial: Node): Node => {
    const declarations = body.flatMap((node) =>
        node.type === 'VariableDeclaration'
            ? node.declarations
            : node.type === 'ExportNamedDeclaration' && node.declaration?.type === 'VariableDeclaration'
              ? node.declaration.declarations
              : [],
    )
    const visited = new Set<string>()
    let current = unwrap(initial)
    while (true) {
        const helperArg = unwrapHelperCall(current)
        if (helperArg) {
            current = helperArg
            continue
        }
        if (current.type === 'Identifier') {
            const name = current.name
            if (visited.has(name)) break
            visited.add(name)
            const declaration = declarations.find((node) => node.id.type === 'Identifier' && node.id.name === name)
            if (declaration?.init) {
                current = unwrap(declaration.init)
                continue
            }
        }
        break
    }
    return current
}

const keyOf = (node: ObjectPropertyKind): string | undefined =>
    node.type !== 'Property'
        ? undefined
        : node.key.type === 'Identifier' && !node.computed
          ? node.key.name
          : node.key.type === 'Literal' && typeof node.key.value === 'string'
            ? node.key.value
            : node.key.type === 'TemplateLiteral' && node.key.expressions.length === 0
              ? (node.key.quasis[0]?.value.cooked ?? undefined)
              : undefined

/** Remove inactive environment literals before bundling the user config. */
export const pruneFilesConfigSource = (source: string, configPath: string, environments: readonly string[]): string => {
    const isCjs = configPath.endsWith('.cjs')
    const parsed = parseSync(configPath, source, { sourceType: isCjs ? 'script' : 'module', lang: isCjs ? 'js' : 'ts' })
    if (parsed.errors.length > 0) {
        throw diagnostics.NUXT_FILES_CONFIG_SOURCE({
            reason: parsed.errors[0]!.message,
            fix: 'Fix the syntax error in files.config.ts.',
        })
    }
    const body = parsed.program.body
    const exported = findExportedExpression(body)
    if (!exported) throw diagnostics.NUXT_FILES_CONFIG_SOURCE({ reason: 'files.config.ts needs a default export.' })
    const root = resolveRootObject(body, exported)
    if (root.type !== 'ObjectExpression') {
        throw diagnostics.NUXT_FILES_CONFIG_SOURCE({
            reason: 'The default Files config must be a static object literal.',
        })
    }
    const edits: Array<{ start: number; end: number; text: string }> = []
    const active = new Set(environments)
    for (const property of root.properties) {
        const key = keyOf(property)
        if (key === undefined) {
            throw diagnostics.NUXT_FILES_CONFIG_SOURCE({
                reason: 'Root Files config properties must use static keys.',
            })
        }
        if (!key.startsWith('$')) continue
        if (key === '$env' && property.type === 'Property') {
            const env = unwrap(property.value)
            if (env.type !== 'ObjectExpression')
                throw diagnostics.NUXT_FILES_CONFIG_SOURCE({
                    reason: '$env must be an object.',
                    fix: 'Set $env to a static object mapping environment names to override objects.',
                })
            for (const entry of env.properties) {
                const name = keyOf(entry)
                if (name === undefined) {
                    throw diagnostics.NUXT_FILES_CONFIG_SOURCE({
                        reason: '$env entries must use static property keys.',
                    })
                }
                if (!active.has(name)) edits.push({ start: entry.start, end: entry.end, text: '...{}' })
            }
        } else if (!active.has(key.slice(1))) {
            edits.push({ start: property.start, end: property.end, text: '...{}' })
        }
    }
    const prunedRanges = edits.map(({ start, end }) => ({ start, end }))
    const isInsidePruned = (start: number, end: number) =>
        prunedRanges.some((range) => start >= range.start && end <= range.end)
    const rewriteRelative = (start: number, end: number, specifier: string) => {
        if (!specifier.startsWith('.') || isInsidePruned(start, end)) return
        edits.push({
            start,
            end,
            text: JSON.stringify(resolve(dirname(configPath), specifier).replaceAll('\\', '/')),
        })
    }
    // The selected module lives under the build directory; preserve relative import resolution.
    for (const node of body) {
        if (!('source' in node) || !node.source) continue
        rewriteRelative(node.source.start, node.source.end, node.source.value)
    }
    const visitDynamicImports = (value: unknown): void => {
        if (Array.isArray(value)) {
            for (const item of value) visitDynamicImports(item)
            return
        }
        if (!isObject(value)) return
        if (
            value.type === 'ImportExpression' &&
            isObject(value.source) &&
            value.source.type === 'Literal' &&
            typeof value.source.value === 'string' &&
            typeof value.source.start === 'number' &&
            typeof value.source.end === 'number'
        ) {
            rewriteRelative(value.source.start, value.source.end, value.source.value)
            return
        }
        for (const child of Object.values(value)) visitDynamicImports(child)
    }
    visitDynamicImports(body)
    let result = source
    for (const edit of edits.toSorted((left, right) => right.start - left.start)) {
        result = result.slice(0, edit.start) + edit.text + result.slice(edit.end)
    }
    return result
}
