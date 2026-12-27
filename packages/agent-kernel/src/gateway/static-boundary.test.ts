/**
 * 静态边界测试：
 * 1. 内核 src 下不得出现旧 Pi coding-agent / agent-core 包的任何导入；
 * 2. 不得对 @earendil-works/pi-ai 做静态值导入/导出（仅允许 import type / export type）；
 * 3. 对 pi-ai 的运行时导入只允许位于 src/gateway/ 内，且必须是 `await import(...)` 动态加载；
 * 4. package.json 依赖不包含被替代的两个包。
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import ts from 'typescript'

const PACKAGE_ROOT = join(import.meta.dir, '..', '..')
const SRC_ROOT = join(PACKAGE_ROOT, 'src')
const GATEWAY_ROOT = join(SRC_ROOT, 'gateway')

const FORBIDDEN_PACKAGES = [
  ['@earendil-works', 'pi-coding-agent'].join('/'),
  ['@earendil-works', 'pi-agent-core'].join('/'),
]

function listTsFiles(dir: string): string[] {
  const result: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      result.push(...listTsFiles(fullPath))
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      result.push(fullPath)
    }
  }
  return result
}

function isPiAiSpecifier(specifier: string): boolean {
  return specifier === '@earendil-works/pi-ai' || specifier.startsWith('@earendil-works/pi-ai/')
}

function isForbiddenSpecifier(specifier: string): boolean {
  return FORBIDDEN_PACKAGES.some((pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`))
}

function isInGatewayDir(filePath: string): boolean {
  const rel = relative(GATEWAY_ROOT, filePath)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

function isTypeOnlyImport(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause
  if (!clause) {
    // 副作用导入（import 'pkg'）属于运行时导入。
    return false
  }
  if (clause.isTypeOnly) {
    return true
  }
  if (clause.name) {
    // 默认导入是值导入。
    return false
  }
  const bindings = clause.namedBindings
  if (!bindings || ts.isNamespaceImport(bindings)) {
    return false
  }
  return bindings.elements.length > 0 && bindings.elements.every((element) => element.isTypeOnly)
}

function isTypeOnlyExport(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) {
    return true
  }
  const clause = node.exportClause
  if (!clause || ts.isNamespaceExport(clause)) {
    return false
  }
  return clause.elements.length > 0 && clause.elements.every((element) => element.isTypeOnly)
}

interface BoundaryViolation {
  file: string
  line: number
  message: string
}

function scanFile(filePath: string): {
  violations: BoundaryViolation[]
  dynamicPiAiImports: number
} {
  const sourceText = readFileSync(filePath, 'utf-8')
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  )
  const violations: BoundaryViolation[] = []
  let dynamicPiAiImports = 0

  const report = (node: ts.Node, message: string): void => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
    violations.push({ file: relative(PACKAGE_ROOT, filePath), line: line + 1, message })
  }

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text
      if (isForbiddenSpecifier(specifier)) {
        report(node, `禁止导入替代包：${specifier}`)
      }
      if (isPiAiSpecifier(specifier) && !isTypeOnlyImport(node)) {
        report(node, `禁止静态值导入 @earendil-works/pi-ai：${specifier}`)
      }
    }

    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text
      if (isForbiddenSpecifier(specifier)) {
        report(node, `禁止重新导出替代包：${specifier}`)
      }
      if (isPiAiSpecifier(specifier) && !isTypeOnlyExport(node)) {
        report(node, `禁止静态值导出 @earendil-works/pi-ai：${specifier}`)
      }
    }

    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expression = node.moduleReference.expression
      if (expression && ts.isStringLiteral(expression)) {
        const specifier = expression.text
        if (isForbiddenSpecifier(specifier) || isPiAiSpecifier(specifier)) {
          report(node, `禁止 import = require 形式加载：${specifier}`)
        }
      }
    }

    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'require'
    ) {
      const [firstArg] = node.arguments
      if (firstArg && ts.isStringLiteral(firstArg)) {
        const specifier = firstArg.text
        if (isForbiddenSpecifier(specifier) || isPiAiSpecifier(specifier)) {
          report(node, `禁止 require 加载：${specifier}`)
        }
      }
    }

    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [firstArg] = node.arguments
      if (firstArg && ts.isStringLiteralLike(firstArg)) {
        const specifier = firstArg.text
        if (isForbiddenSpecifier(specifier)) {
          report(node, `禁止动态导入替代包：${specifier}`)
        }
        if (isPiAiSpecifier(specifier)) {
          dynamicPiAiImports += 1
          if (!isInGatewayDir(filePath)) {
            report(node, `pi-ai 运行时导入必须收口在 src/gateway/ 内：${specifier}`)
          }
          if (!node.parent || !ts.isAwaitExpression(node.parent)) {
            report(node, `pi-ai 动态导入必须使用 await import(...)：${specifier}`)
          }
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return { violations, dynamicPiAiImports }
}

describe('agent-kernel 静态依赖边界', () => {
  test('Given 内核源码 When 扫描全部 import/export/动态导入 Then 不违反 pi-ai 收口与替代包红线', () => {
    const files = listTsFiles(SRC_ROOT)
    expect(files.length).toBeGreaterThan(0)

    const violations: BoundaryViolation[] = []
    let dynamicPiAiImports = 0
    for (const file of files) {
      const result = scanFile(file)
      violations.push(...result.violations)
      dynamicPiAiImports += result.dynamicPiAiImports
    }

    expect(violations).toEqual([])
    // 确认扫描器确实识别到了 gateway 内的动态导入，而不是因写法不匹配漏扫。
    expect(dynamicPiAiImports).toBeGreaterThan(0)
  })

  test('Given package.json When 检查依赖声明 Then 不包含 pi-coding-agent / pi-agent-core', () => {
    const packageJsonPath = join(PACKAGE_ROOT, 'package.json')
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as {
      name: string
      version: string
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
    }
    expect(packageJson.name).toBe('@proma/agent-kernel')
    expect(packageJson.version).toMatch(/^\d+\.\d+\.\d+$/)

    const allDependencyNames = [
      ...Object.keys(packageJson.dependencies ?? {}),
      ...Object.keys(packageJson.devDependencies ?? {}),
      ...Object.keys(packageJson.peerDependencies ?? {}),
      ...Object.keys(packageJson.optionalDependencies ?? {}),
    ]
    for (const forbidden of FORBIDDEN_PACKAGES) {
      expect(allDependencyNames).not.toContain(forbidden)
    }
    expect(Object.keys(packageJson.dependencies ?? {}).sort()).toEqual([
      '@earendil-works/pi-ai',
      'typebox',
    ])
    expect(packageJson.dependencies?.['@earendil-works/pi-ai']).toBe('1.12.0')
    expect(packageJson.dependencies?.typebox).toBe('1.3.27')
  })
})
