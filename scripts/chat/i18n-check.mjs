// Checks the Hindi dictionary against the chat screens.
//   node scripts/chat/i18n-check.mjs
// Reads every sentence passed to t('…') or <Rich text="…"> under src/chat and src/location,
// and reports the ones that have no Hindi yet (they would show in English) and the
// Hindi entries that no screen uses any more. Exit code 1 when a sentence is missing.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

// Shown as they are in both languages, on purpose.
const KEEP_ENGLISH = new Set(['English', 'हिंदी (Hindi)'])

/** Sentences that reach t() through a variable (lists of labels, server replies), so the scan cannot see them. */
const FROM_LISTS = /^\s*(?:label|note|text|confirm|onDone|offDone|auto_company|auto_team|auto_project|bot): '((?:[^'\\]|\\.)+)'/gm
const INLINE_LABEL = /\blabel: '((?:[^'\\]|\\.)+)'/g

const used = new Set()
function scan(file) {
  const src = fs.readFileSync(file, 'utf8')
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const literal = (x) => {
    if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) used.add(x.text)
    else if (ts.isConditionalExpression(x)) { literal(x.whenTrue); literal(x.whenFalse) }
    else if (ts.isBinaryExpression(x)) { literal(x.left); literal(x.right) }
    else if (ts.isParenthesizedExpression(x)) literal(x.expression)
  }
  const visit = (n) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 't' && n.arguments.length) literal(n.arguments[0])
    if (ts.isJsxSelfClosingElement(n) && n.tagName.getText() === 'Rich') {
      for (const p of n.attributes.properties) {
        if (ts.isJsxAttribute(p) && p.name.getText() === 'text' && p.initializer && ts.isStringLiteral(p.initializer)) used.add(p.initializer.text)
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  if (/components[\\/](AdminPanel|ChatList|HealthTab|InfoPanel|Welcome)\.tsx$|lib[\\/]schedule\.ts$/.test(file)) {
    for (const re of [FROM_LISTS, INLINE_LABEL]) for (const m of src.matchAll(re)) used.add(m[1].replace(/\\'/g, "'"))
  }
}
function walk(dir) {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, f.name)
    if (f.isDirectory()) { if (f.name !== 'i18n') walk(p) } else if (/\.tsx?$/.test(f.name) && !/\.test\./.test(f.name)) scan(p)
  }
}
walk(path.join(root, 'src/chat'))
walk(path.join(root, 'src/location'))

// The dictionary is plain data, so it can be read without a build step.
const hiSrc = fs.readFileSync(path.join(root, 'src/chat/i18n/hi.ts'), 'utf8')
const js = ts.transpileModule(hiSrc, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
const { hi } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'))

const missing = [...used].filter((k) => !(k in hi) && !KEEP_ENGLISH.has(k) && /[A-Za-z]/.test(k)).sort()
// server replies and list labels are looked up by variable, so "unused" is only a hint
const unused = Object.keys(hi).filter((k) => !used.has(k))

const braces = (s) => (s.match(/\{\w+\}/g) ?? []).sort().join(' ')
const broken = Object.entries(hi).filter(([k, v]) => braces(k) !== braces(v) || (k.split('**').length !== v.split('**').length))

console.log(`${used.size} sentences on screen, ${Object.keys(hi).length} Hindi entries`)
if (broken.length) console.log(`\nWrong {parts} or **bold** marks (${broken.length}):\n` + broken.map(([k]) => '  ' + k).join('\n'))
if (missing.length) console.log(`\nNo Hindi yet (${missing.length}):\n` + missing.map((k) => '  ' + k).join('\n'))
if (process.argv.includes('--unused')) console.log(`\nNot found by the scan (${unused.length}), mostly server replies:\n` + unused.map((k) => '  ' + k).join('\n'))
if (!missing.length && !broken.length) console.log('HINDI CHECK PASSED')
process.exit(missing.length || broken.length ? 1 : 0)
