#!/usr/bin/env node
/**
 * Qué apps falta probar en un teléfono real.
 *
 *   node dotrino-index/phone.mjs                                    # lista
 *   node dotrino-index/phone.mjs done here                          # ya se probó: quita la marca
 *   node dotrino-index/phone.mjs add here c3c1276 "Qué hay que mirar" [2026-12-25]
 *
 * La app se nombra con o sin `dotrino-`. `add` sobre una app ya marcada cambia su marca. Los
 * dos rehacen `index.html` con los datos de `ecosistema.json`: no se mide ningún repo.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { webPage } from './index-web.mjs'
import { readPhonePending, writePhonePending } from './lib/phone.mjs'
import { sh } from './lib/common.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const USAGE = 'Uso: phone.mjs [list] | done <app> | add <app> <commit> "<qué mirar>" [AAAA-MM-DD]'

/** @param {string} message @returns {never} */
const fail = (message) => { console.error(message); process.exit(1) }

const [command = 'list', ...args] = process.argv.slice(2)
const data = /** @type {import('./lib/types.js').WebData} */ (JSON.parse(readFileSync(join(HERE, 'ecosistema.json'), 'utf8')))
const marks = readPhonePending(HERE)

/**
 * El repo de una app, o se para diciendo que no existe. Vale lo publicado en la página y lo ya
 * marcado, para poder quitar la marca de una app que se renombró.
 * @param {string|undefined} name
 * @returns {string}
 */
function repoOf (name) {
  if (!name) return fail(USAGE)
  const known = [...new Set([...data.pieces.map((p) => p.repo), ...Object.keys(marks)])]
  const repo = known.find((r) => r === name || r === 'dotrino-' + name)
  if (repo) return repo
  const similar = known.filter((r) => r.includes(name))
  return fail(`No existe la app «${name}» en el índice.` + (similar.length ? ` ¿Es ${similar.join(' o ')}?` : ''))
}

/** Guarda las marcas y rehace la página. La página se arma antes de escribir nada. */
function save () {
  const page = webPage(data, marks)
  writePhonePending(HERE, marks)
  writeFileSync(join(HERE, 'index.html'), page)
  console.log('→ phone-pending.json + index.html. Se publica con commit y push.')
}

if (command === 'list' && !args.length) {
  const entries = Object.entries(marks)
  for (const [repo, m] of entries) console.log(`${repo} · desde ${m.since} (${m.commit})\n  ${m.check}`)
  console.log(entries.length ? `${entries.length} por probar en un teléfono` : 'Nada por probar en un teléfono.')
} else if (command === 'done' && args.length === 1) {
  const repo = repoOf(args[0])
  if (!marks[repo]) fail(`${repo} no tiene nada pendiente de probar en un teléfono.`)
  delete marks[repo]
  console.log(`${repo}: probada, marca quitada. Quedan ${Object.keys(marks).length}.`)
  save()
} else if (command === 'add' && (args.length === 3 || args.length === 4)) {
  const [name, commit, check, since = sh('date', ['+%Y-%m-%d']) || ''] = args
  const repo = repoOf(name)
  if (!/^[0-9a-f]{7,40}$/.test(commit)) fail(`«${commit}» no es un commit.\n${USAGE}`)
  if (!check.trim()) fail(`Falta qué hay que mirar.\n${USAGE}`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) fail(`«${since}» no es una fecha.\n${USAGE}`)
  const existed = Boolean(marks[repo])
  marks[repo] = { since, commit, check: check.trim() }
  console.log(`${repo}: marca ${existed ? 'cambiada' : 'puesta'}.`)
  save()
} else fail(USAGE)
