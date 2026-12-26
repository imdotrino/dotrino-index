// Las marcas de «por probar en un teléfono»: el comando, y que `index.mjs` no las pierda.
// Todo corre sobre una copia en una carpeta temporal.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = dirname(dirname(fileURLToPath(import.meta.url)))
const MARKS = {
  'dotrino-here': { since: '2026-12-25', commit: 'c3c1276', check: 'Mira <el mapa>' },
  'dotrino-sudoku': { since: '2026-12-25', commit: '0e1fc9a', check: 'Juega una partida' }
}

/**
 * Una copia del repo con dos marcas, que se borra al acabar la prueba.
 * @param {import('node:test').TestContext} t
 */
function copy (t) {
  const root = mkdtempSync(join(tmpdir(), 'dotrino-index-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'dotrino-index')
  cpSync(REPO, dir, { recursive: true, filter: (f) => !['node_modules', '.git', '.npmrc'].includes(basename(f)) })
  writeFileSync(join(dir, 'phone-pending.json'), JSON.stringify(MARKS))
  /** @param {string} f */
  const read = (f) => readFileSync(join(dir, f), 'utf8')
  return {
    root,
    read,
    marks: () => JSON.parse(read('phone-pending.json')),
    /** Las marcas que lleva dentro la página. */
    onPage: () => JSON.parse(/id="phone-pending">(.*)<\/script>/.exec(read('index.html'))?.[1] || 'null'),
    /** @param {string} script @param {...string} args */
    run: (script, ...args) => spawnSync(process.execPath, [join(dir, script), ...args], { encoding: 'utf8' })
  }
}

test('la página publicada lleva las marcas de phone-pending.json', () => {
  const page = readFileSync(join(REPO, 'index.html'), 'utf8')
  const marks = JSON.parse(readFileSync(join(REPO, 'phone-pending.json'), 'utf8'))
  assert.deepEqual(JSON.parse(/id="phone-pending">(.*)<\/script>/.exec(page)?.[1] || 'null'), marks)
})

test('done quita la marca y rehace la página sin medir', (t) => {
  const c = copy(t)
  const before = c.read('ecosistema.json')
  const r = c.run('phone.mjs', 'done', 'here')
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(Object.keys(c.marks()), ['dotrino-sudoku'])
  assert.deepEqual(c.onPage(), c.marks())
  assert.equal(c.read('ecosistema.json'), before)
})

test('done acepta el nombre entero y avisa si no había marca', (t) => {
  const c = copy(t)
  assert.equal(c.run('phone.mjs', 'done', 'dotrino-here').status, 0)
  const again = c.run('phone.mjs', 'done', 'here')
  assert.equal(again.status, 1)
  assert.match(again.stderr, /no tiene nada pendiente/)
})

test('una app que no existe se avisa y no cambia nada', (t) => {
  const c = copy(t)
  const page = c.read('index.html')
  for (const args of [['done', 'sudok'], ['add', 'sudok', 'abcdef1', 'algo']]) {
    const r = c.run('phone.mjs', ...args)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /No existe la app «sudok».*dotrino-sudoku/)
  }
  assert.deepEqual(c.marks(), MARKS)
  assert.equal(c.read('index.html'), page)
})

test('add pone la marca, la cambia, y rechaza lo mal escrito', (t) => {
  const c = copy(t)
  assert.equal(c.run('phone.mjs', 'add', 'trivia', 'bcd4d9e', 'Abre un enlace', '2026-12-24').status, 0)
  assert.deepEqual(c.marks()['dotrino-trivia'], { since: '2026-12-24', commit: 'bcd4d9e', check: 'Abre un enlace' })
  assert.equal(c.run('phone.mjs', 'add', 'trivia', 'bcd4d9e', 'Otra cosa').status, 0)
  assert.equal(c.marks()['dotrino-trivia'].check, 'Otra cosa')
  assert.match(c.marks()['dotrino-trivia'].since, /^\d{4}-\d{2}-\d{2}$/)
  assert.deepEqual(c.onPage(), c.marks())
  const now = c.marks()
  for (const args of [['trivia', 'main', 'x'], ['trivia', 'bcd4d9e', ' '], ['trivia', 'bcd4d9e', 'x', 'ayer'], ['trivia']]) {
    assert.equal(c.run('phone.mjs', 'add', ...args).status, 1)
  }
  assert.deepEqual(c.marks(), now)
})

test('sin orden, lista; una orden desconocida falla', (t) => {
  const c = copy(t)
  const r = c.run('phone.mjs')
  assert.match(r.stdout, /dotrino-here · desde 2026-12-25 \(c3c1276\)\n {2}Mira <el mapa>/)
  assert.match(r.stdout, /2 por probar/)
  assert.equal(c.run('phone.mjs', 'quitar', 'here').status, 1)
})

test('una pasada parcial de index.mjs conserva las marcas', (t) => {
  const c = copy(t)
  // El disco de un colaborador: este repo y una sola app, que además está marcada.
  const app = join(c.root, 'dotrino-sudoku')
  mkdirSync(app)
  writeFileSync(join(app, 'package.json'), '{"name":"sudoku","version":"9.9.9"}')
  writeFileSync(join(app, 'index.html'), '<title>x</title>')
  const r = c.run('index.mjs', '--web')
  assert.equal(r.status, 0, r.stderr)
  const data = JSON.parse(c.read('ecosistema.json'))
  assert.equal(data.pieces.find((/** @type {{ repo: string }} */ p) => p.repo === 'dotrino-sudoku').version, '9.9.9')
  assert.ok(data.inherited > 50)
  assert.deepEqual(c.marks(), MARKS)
  assert.deepEqual(c.onPage(), MARKS)
})

test('con phone-pending.json ilegible se para, no publica una página sin marcas', (t) => {
  const c = copy(t)
  writeFileSync(join(c.root, 'dotrino-index', 'phone-pending.json'), '{')
  assert.notEqual(c.run('phone.mjs').status, 0)
  assert.notEqual(c.run('index.mjs', '--web').status, 0)
})
