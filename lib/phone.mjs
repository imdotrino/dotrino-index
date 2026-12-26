/**
 * Lo que falta probar en un teléfono real (`phone-pending.json`). No se mide: lo anota
 * `phone.mjs` y la página solo lo lee. Vive fuera de `ecosistema.json` para que ninguna pasada
 * de `index.mjs`, completa o parcial, lo pueda borrar.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** @typedef {import('./types.js').PhonePending} PhonePending */

const FILE = 'phone-pending.json'

/**
 * Las marcas, por repo. Si el archivo falta o está mal, falla: una página sin marcas diría
 * que todo está probado.
 * @param {string} dir la carpeta de este repo
 * @returns {PhonePending}
 */
export function readPhonePending (dir) {
  const marks = /** @type {PhonePending} */ (JSON.parse(readFileSync(join(dir, FILE), 'utf8')))
  for (const [repo, m] of Object.entries(marks)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(m.since) || !/^[0-9a-f]{7,40}$/.test(m.commit) || !m.check?.trim()) {
      throw new Error(`${FILE}: invalid mark for ${repo} (needs since, commit and check)`)
    }
  }
  return marks
}

/**
 * @param {string} dir
 * @param {PhonePending} marks
 */
export function writePhonePending (dir, marks) {
  const sorted = Object.fromEntries(Object.entries(marks).sort(([a], [b]) => a.localeCompare(b)))
  writeFileSync(join(dir, FILE), JSON.stringify(sorted, null, 2) + '\n')
}
