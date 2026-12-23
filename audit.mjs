#!/usr/bin/env node
/**
 * AUDITORÍA DE CONVENCIONES POR IA — el indicador que ningún `grep` puede dar.
 *
 *   node dotrino-index/audit.mjs                # audita a quien le toca (ver abajo)
 *   node dotrino-index/audit.mjs --all          # vuelve a auditar todo, le toque o no
 *   node dotrino-index/audit.mjs dotrino-eco …  # solo esos repos, le toque o no
 *   node dotrino-index/audit.mjs --limit 5      # tope de repos por pasada (esto cuesta dinero)
 *   node dotrino-index/audit.mjs --dry-run      # solo dice a quién le toca y por qué
 *   node dotrino-index/audit.mjs --model opus   # por defecto sonnet
 *
 * A QUIÉN LE TOCA. No se audita en cada pasada: cuesta dinero y minutos. Solo se
 * audita un repo si (a) no tiene auditoría, (b) acumuló 10 commits CON SUSTANCIA
 * desde el commit que se auditó, o (c) se movió y su auditoría se quedó 30 días
 * atrás. Un commit suelto no lo dispara —arreglar una coma no cambia el veredicto—
 * y la fontanería no cuenta: una tanda mecánica que pasa por 50 repos el mismo día
 * no puede mandar 50 auditorías a la cola. Los dos umbrales se escriben DENTRO de
 * `audit.json`, para que `index.mjs` marque en rojo con el mismo criterio con que
 * el auditor decide volver a mirar: si discreparan, la página diría «atrasada» de
 * algo que este script considera al día.
 *
 * QUÉ REVISA. Ocho reglas que **no se pueden comprobar con un patrón** porque hay
 * que leer y entender lo que dice el código:
 *
 *   voseo      §9    la copy de usuario en español va en tuteo, nunca en voseo
 *   english    §8.1  identificadores, nombres de archivo, rutas, claves y LOGS en inglés
 *   plain      §9.1  la copy pública se entiende sin saber de tecnología
 *   pillars    CLAUDE.md  nada de reimplementar a mano lo que ya hace un `@dotrino/*`
 *   sealed     §4.1  lo que se manda por mensaje dirigido va sellado, no en claro
 *   encrypted  §4.1  NADA viaja en claro por la red: ni en peticiones firmadas sin sellar, ni
 *                    al lado de un sobre, ni por HTTP/WS sin TLS (dueño, 2026-10-26)
 *   typed      —     tipado fuerte: JSDoc en lo que se exporta y comprobación estricta
 *                    (`checkJs` + `strict`, `tsc --noEmit`) (dueño, 2026-10-26)
 *   duplicate  CLAUDE.md  la misma cosa escrita dos veces DENTRO del repo
 *
 * CADA ENTRADA ANOTA CONTRA QUÉ REGLAS SE AUDITÓ (`rules` en `audit.json`). Sin eso,
 * añadir una regla convertiría a los 67 repos ya auditados en limpios de algo que
 * nunca se les miró, y el índice lo pintaría en verde: el repliegue mudo que
 * `CLAUDE.md` prohíbe. A un repo al que le falte una regla le toca auditarse, igual
 * que a uno atrasado.
 *
 * Un `grep` de «podés|tenés|vos» acierta la mitad y grita en falso dentro del código
 * y del inglés; y «este identificador está en español» o «esto es un cliente del
 * proxio escrito a mano» no es un patrón, es una lectura.
 *
 * CÓMO. Un `claude -p` por repo, de SOLO LECTURA: `--restricted` le quita Bash y la
 * red, y solo le quedan Read/Grep/Glob. El prompt entero viaja acá dentro a
 * propósito — los documentos de norma (`CONVENCIONES-APPS.md`, `CLAUDE.md`) viven en
 * el superrepo privado, así que quien clone este repo junto a dos apps puede
 * auditarlas igual, sin tenerlos. El precio: si la norma cambia, este texto se
 * actualiza a mano.
 *
 * QUÉ ESCRIBE. `audit.json`, al lado de `ecosistema.json` y con la misma regla: SUMA.
 * Cada pasada reescribe los repos que auditó y deja los demás como estaban, con la
 * fecha, el commit y el modelo con que se los auditó. `index.mjs` lo lee y saca DOS
 * indicadores: los hallazgos, y la brecha entre la última auditoría y el último
 * commit — una auditoría de hace 40 commits no dice nada del código de hoy, igual que
 * un README que no se toca desde hace 40.
 *
 * POR QUÉ NO VA DENTRO DE `index.mjs`: ese script es barato y sin red, se corre a
 * cada rato. Esto cuesta dinero y minutos, y se corre cuando toca.
 */
import { writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { daysBetween, PLUMBING, PRIVATE_REPOS, sh, git, readJson, ecosystemRepos } from './lib/common.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const OUT = join(HERE, 'audit.json')

// ─── argumentos ────────────────────────────────────────────────────────────

const argv = process.argv.slice(2)
/** @param {string} name @returns {boolean} */
const flag = (name) => argv.includes(name)
/** @param {string} name @param {string} fallback @returns {string} */
const option = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const ALL = flag('--all')
const PRUNE = flag('--prune')
const DRY = flag('--dry-run')
const MODEL = option('--model', 'sonnet')
const LIMIT = Number(option('--limit', '0')) || Infinity
const JOBS = Number(option('--jobs', '3')) || 3
/** Nombres sueltos = los repos que se piden a mano (se auditan hayan cambiado o no). */
const ASKED = argv.filter((a, i) =>
  !a.startsWith('--') && argv[i - 1] !== '--model' && argv[i - 1] !== '--limit' &&
  argv[i - 1] !== '--jobs')

// Lo que NO se audita: `PRIVATE_REPOS` (lib/common.mjs). `audit.json` se publica en este
// repo, que es público, y los hallazgos de un repo privado citarían su código.

/** Los repos del ecosistema que se auditan (`ecosystemRepos`, lib/common.mjs), sin los privados. */
const repos = () => ecosystemRepos(ROOT).filter(d => !PRIVATE_REPOS.has(d))

// ─── a quién le toca ───────────────────────────────────────────────────────

/**
 * Los dos umbrales de re-auditoría. Se escriben también en `audit.json`: es el dato
 * con el que `index.mjs` decide si pinta la auditoría en rojo, y así el informe no
 * puede llamar «atrasado» a algo que este script no va a volver a mirar.
 */
const THRESHOLD_COMMITS = 10
const THRESHOLD_DAYS = 30
// Lo que no cuenta como cambio (`PLUMBING`) es la misma lista que usa `index.mjs`: vive en
// `lib/common.mjs`, y por eso el umbral de re-auditoría y el informe no pueden discrepar.

/**
 * Las reglas que se auditan HOY, en el orden en que se le explican al auditor. Viaja
 * dentro de cada entrada de `audit.json` para que se sepa contra qué se miró ese repo:
 * una auditoría de agosto no comprobó una regla de septiembre, y darla por limpia en
 * ella sería inventarse un verde. Al añadir una regla acá, todos los repos anteriores
 * pasan a estar pendientes de esa regla, y se van llenando conforme les toque.
 */
const RULE_IDS = ['voseo', 'english', 'plain', 'pillars', 'sealed', 'encrypted', 'typed', 'duplicate']

/**
 * Por qué le toca a este repo, o `null` si su auditoría sigue valiendo. Devuelve el
 * motivo en texto para poder decirlo: «sin auditar» y «17 commits desde la
 * auditoría» son cosas distintas y quien mira la cola quiere saber cuál es.
 * @param {string} repo
 * @returns {string|null}
 */
function reasonToAudit (repo) {
  const dir = join(ROOT, repo)
  const before = previous.repos?.[repo]
  if (!before) return 'sin auditar'
  // Una auditoría sin commit anotado no se puede fechar contra nada: vale como no
  // hecha. (Pasa si el repo no era un repo de git cuando se auditó.)
  if (!before.commit) return 'la auditoría no anotó su commit'
  // Auditada, sí, ¿pero contra qué? Lo que no se miró no está limpio: está sin mirar.
  // Una entrada anterior a que esto se anotara no puede decirlo, así que vale como no
  // hecha — y una a la que le falte una regla nueva le toca por esa regla.
  if (!Array.isArray(before.rules)) return 'la auditoría no anotó contra qué reglas se hizo'
  const rules = before.rules
  const unchecked = RULE_IDS.filter(r => !rules.includes(r))
  if (unchecked.length) return `nunca se le pasó: ${unchecked.join(', ')}`
  const head = git(dir, 'rev-parse', '--short', 'HEAD')
  if (!head || before.commit === head) return null
  // Auditoría de otra persona sobre un commit que este clon no tiene: no se puede
  // medir la brecha, así que se vuelve a auditar en vez de darla por buena.
  if (git(dir, 'cat-file', '-e', before.commit) === null) return 'el commit auditado no está en este clon'
  const commits = Number(git(dir, 'rev-list', '--count', `${before.commit}..HEAD`, '--', '.', ...PLUMBING) ?? 0) || 0
  if (commits >= THRESHOLD_COMMITS) return `${commits} commits desde la auditoría`
  if (!commits) return null
  const days = daysBetween(before.date, git(dir, 'log', '-1', '--format=%cs') || null)
  if (days !== null && days >= THRESHOLD_DAYS) return `${commits} commit(s) y ${days} días de brecha`
  return null
}

// ─── las reglas, tal como se le dan al auditor ─────────────────────────────

/**
 * Cada regla dice también QUÉ NO ES INFRACCIÓN, y eso ocupa la mitad del texto por
 * una razón cara: un indicador que grita en falso se aprende a ignorar, y entonces
 * deja de medir. Los comentarios en español, los README técnicos y los pilares
 * implementándose a sí mismos son los tres falsos positivos obvios.
 */
const RULES = `
### 1. \`voseo\` — la copy de usuario va en tuteo (§9)

Todo el texto **en español que lee el usuario** (UI, i18n, labels, placeholders,
botones, mensajes, \`aria-label\`, \`title\`, \`alt\`, meta description, textos que la
CLI le imprime a quien la usa) va en **español neutro con tuteo**.

- Infracción: *vos, sos, podés, tenés, querés, hacé, andá, mirá, fijate, elegí, creá,
  jugá, unite, pegá, dale, acá, tenés que, probá, revisá, dejá, poné*.
- Correcto: *tú, eres, puedes, tienes, quieres, haz, ve, mira, fíjate, elige, crea,
  juega, únete, pega, aquí, prueba, revisa, deja, pon*.

**NO es infracción:** el voseo en **comentarios del código**, en el **README**, en
\`docs/\`, en mensajes de commit ni en documentos de diseño — eso no lo lee el usuario
de la app. Tampoco lo es una palabra que solo se parece (*está, acabó, miró, creó*
son pretéritos o esdrújulas normales, no imperativos voseantes).

### 2. \`english\` — el código va en inglés (§8.1)

Lo que lee una máquina o quien programa va en **inglés**:

- nombres de variables, funciones, clases, campos y **nombres de archivo**
- **rutas y subrutas** de la app (\`/vault\`, no \`/boveda\`)
- claves de eventos, mensajes de protocolo y de configuración
- **logs y mensajes de error**: lo que va a la consola, al daemon, a la bitácora, a un
  \`throw new Error(...)\`, a un \`console.error\`, a un \`catch\`. Es lo que se pega en un
  issue y lo que lee quien no habla español.

**NO es infracción:** los **comentarios en español** (están permitidos y son
deseables), la documentación, los mensajes de commit, y la **copy que lee el usuario**
(esa sigue la regla 1 y es bilingüe). Un identificador en inglés con un comentario en
español al lado es exactamente lo que se espera.

**Excepción del wiki (\`dotrino-wiki\`):** los **slugs de las páginas del wiki** están en
español a propósito y **no se reportan** (\`/herramientas/contrasenas/\`,
\`/vault/emparejar/\`), también los de la versión inglesa bajo \`/en/\`. Ahí la ruta
identifica un documento, no código, y renombrarlas rompería los enlaces publicados. La
excepción es solo del wiki: en las apps y los servicios las rutas van en inglés.

**La frontera que hay que juzgar:** un texto que sirve para **diagnosticar** va en
inglés; un texto que **es la interfaz** de la herramienta sigue la regla 1. Si un
\`console.log\` es la salida que la CLI le muestra a quien la usa, es copy; si es una
traza de arranque o de fallo, es log.

### 3. \`plain\` — la copy pública se entiende sin saber de tecnología (§9.1)

En la **copy pública** (portada, landing, hero, descripciones, onboarding, textos de
UI, meta description) se explica **el beneficio**, no la implementación.

- Argot prohibido ahí: *certificador, CA, delegación, web-of-trust, headless, daemon,
  fingerprint, scope, proxy, token, E2E, self-hosted, endpoint, hash, payload, iframe*.
- Cada término técnico se traduce a un beneficio claro: *"tu llave nunca sale de tu
  máquina"* en vez de *"custodia delegada de la clave maestra"*.

**NO es infracción:** el \`README\`, \`docs/\`, los comentarios y la documentación técnica
— su público es quien programa y ahí los términos técnicos están permitidos. Tampoco
lo es un bloque de instalación (\`npx …\`) en la landing de una herramienta de línea de
comandos, que por definición se dirige a quien va a instalarla.

### 4. \`pillars\` — no se reimplementa a mano lo que ya hace un \`@dotrino/*\`

Identidad, transporte, almacenamiento, reputación y la UI compartida son de los
paquetes del ecosistema. Reimplementar su subconjunto dentro de una app **está
prohibido**, aunque funcione. Lo que hay que buscar:

- un **cliente WebSocket casero** contra \`proxy.dotrino.com\` (o cualquier \`new
  WebSocket\` que hable ese protocolo) en vez de \`@dotrino/proxy-client\`
- **firma o cifrado propios** (\`crypto.subtle.sign\`, ECDSA, AES, derivación de claves)
  en vez de \`@dotrino/identity\`
- un **almacén propio** (otro backend, otro subdominio, un IndexedDB paralelo para el
  contenido del usuario) en vez de \`@dotrino/store\`
- una **tarjeta de perfil o de reputación a mano** (campos de identidad, estrellas,
  porcentaje de reputación) en vez de \`<dotrino-profile>\`
- una **barra superior armada a mano** (marca + volver + idioma + perfil + moneda) en
  vez de \`<dotrino-topbar>\`; la señal delatora es un \`flex-wrap\` o un \`@media\` de
  topbar dentro de la app
- un **modal de compartir propio** en vez de \`<dotrino-share>\`

**No son solo los cinco pilares grandes: vale CUALQUIER paquete \`@dotrino/*\` que ya
exista.** Publicados hoy: \`identity\`, \`proxy-client\`, \`store\`, \`reputation\`, \`verifier\`,
\`geo\`, \`compat\`, \`content\`, \`support\`, \`profile\`, \`share\`, \`qr\`, \`install\`,
\`notifications\`, \`nav\`, \`topbar\`, \`tutorial\`, \`lobby\`, \`remote-agent\`, \`sealers\`,
\`roadmap\`, \`webrtc\`, \`sso-client\`, \`inspector\`. Ejemplo real: generar o leer un QR a
mano (\`jsQR\`, un generador propio) teniendo \`@dotrino/qr\` es una infracción de ESTA
regla — no de la 6.

**NO es infracción:** que el propio pilar implemente lo suyo (\`dotrino-identity\` hace
criptografía, \`dotrino-proxy\` habla su protocolo, \`dotrino-store\` guarda, \`dotrino-qr\`
dibuja códigos: es su trabajo); que un servidor o un agente de Node implemente el lado
servidor de un protocolo; los tests; ni un \`localStorage\` para preferencias de UI
(tema, idioma, pestaña activa), que está permitido.

### 5. \`sealed\` — lo dirigido va sellado, no en claro (§4.1)

\`@dotrino/proxy-client\` **no cifra**: \`sendByPubkey\`/\`send\` enrutan por clave pública
y mandan el contenido tal cual, legible para quien opere el proxio. Toda app que mande
algo del usuario por mensaje dirigido debe usar \`sendSealed()\` y arrancar el cliente
con \`requireSealed: true\`.

- Infracción: se usa \`sendByPubkey\` o \`send\` con contenido del usuario y **no** aparece
  \`sendSealed\` ni \`requireSealed\` por ninguna parte.
- **NO es infracción:** los **canales públicos** (\`publish\`/\`list\`), que son públicos
  por diseño; ni un repo que cifra el payload por su cuenta antes de mandarlo (si lo
  ves, dilo en \`notes\`, no como hallazgo).

### 6. \`encrypted\` — NADA viaja en claro por la red (dueño, 2026-10-26: «NADA NUNCA EN CLARO»)

La regla 5 mira una cosa concreta (\`sendByPubkey\` sin \`sendSealed\` en una app). Esta mira
**cualquier** comunicación por red del repo —mensajes del proxio, RPC entre aparatos y la
bóveda, \`fetch\` a un servidor, WebSocket, lo que se publica en un canal— y pregunta si
algo del usuario o de su configuración viaja legible. Firmar no es cifrar: una petición
firmada se puede leer entera por el camino.

- Infracción: un mensaje **firmado pero no sellado** que lleva datos del usuario o de su
  configuración en claro: valores, contraseñas, contenido, **y también los nombres** (de
  variables, de cajones, de archivos, de contactos) cuando dicen algo de quien los usa.
  Pasó en la bóveda el 2026-10-26: ver una variable mandaba su nombre y su cajón sin cifrar.
- Infracción: **datos en claro al lado de un sobre**: el valor va sellado, pero el mismo
  mensaje lleva en sus campos de fuera lo que el sobre protegía (el nombre, el destino, un
  resumen).
- Infracción: **transporte sin TLS** para algo que no es local: \`http://\` o \`ws://\` hacia
  un dominio o una IP pública en código que corre en producción.
- Infracción: **secretos en la URL** (query string o ruta) de una petición a un servidor:
  se quedan en logs y cachés aunque vaya por HTTPS.
- **NO es infracción:** llaves **públicas**, firmas, nonces, números de pedido, versiones y
  lo que el enrutado necesita (a qué llave va); los **canales públicos** por diseño
  (\`publish\`/\`list\`) con contenido que es público; \`localhost\`/\`127.0.0.1\` y los tests;
  lo que va dentro del \`#fragment\` (no llega al servidor); y un mensaje que la regla 5 ya
  cubre (\`sendByPubkey\` sin sellar en una app): un hallazgo, una regla.

Exijo **el campo concreto** que viaja en claro y **dónde se manda** (\`file\`/\`line\` del
envío, y en \`why\` qué campo y por qué dice algo del usuario).

### 7. \`typed\` — tipado fuerte: JSDoc y comprobación estricta (dueño, 2026-10-26)

El ecosistema es JavaScript, y el tipado se hace con **JSDoc comprobado por TypeScript**
(\`checkJs\`), sin pasar a \`.ts\`. Que el archivo diga qué recibe y qué devuelve, y que
algo lo compruebe, es lo que caza un campo mal escrito antes de que llegue a producción.

- Infracción: el repo tiene JavaScript propio y **nada lo comprueba**: ni un
  \`tsconfig.json\`/\`jsconfig.json\` con \`checkJs: true\`, ni \`// @ts-check\` en los archivos.
- Infracción: la comprobación está **floja**: \`strict: false\`, \`noImplicitAny: false\` o
  \`strictNullChecks: false\`. Un solo hallazgo por repo, en el archivo de configuración.
- Infracción: **no hay forma de correrla**: falta un script (\`typecheck\`, \`check\`…) que
  llame a \`tsc --noEmit\` (o equivalente), o existe y ningún workflow de CI lo ejecuta.
- Infracción: una **función, clase o método exportado** sin JSDoc que diga los tipos de lo
  que recibe y devuelve (\`@param {…}\`, \`@returns {…}\`). Repórtalo por archivo (el
  primero que veas y cuántos más hay en \`why\`), no uno por función.
- Infracción: **escapes sin motivo**: \`// @ts-ignore\`, \`// @ts-nocheck\`, o \`{any}\`/\`{*}\`
  en un tipo, sin un comentario al lado que diga por qué.
- **NO es infracción:** código en TypeScript (ya está tipado); lo vendorizado o generado
  (manda su fuente); los tests y los archivos de configuración (\`vite.config.js\`…); una
  landing estática sin build con un \`<script>\` pequeño en línea; y \`{any}\` con su porqué
  escrito (p. ej. lo que llega de un \`JSON.parse\` y se valida a mano justo después).

### 8. \`duplicate\` — la misma cosa escrita dos veces DENTRO de este repo

La regla que ordena el ecosistema es la reutilización: *reusar es la norma*. La regla 4
vigila que no se rehaga a mano un paquete \`@dotrino/*\`; esta vigila lo otro, que no lo
mira nadie — **la misma cosa escrita dos veces dentro de este mismo repo**.

- Infracción: un **bloque de lógica copiado casi igual en dos archivos** (una
  normalización, un parseo, un cálculo, una validación, el formateo de una fecha, la
  construcción de la misma URL) que podría ser una sola función.
- Infracción: **dos implementaciones distintas de lo mismo conviviendo** — dos clientes
  del mismo servicio, dos formas de leer la misma configuración, dos modales que hacen
  lo mismo, dos funciones con nombres distintos y el mismo cuerpo. La señal delatora:
  arreglar un fallo obligaría a tocar los dos sitios, y olvidarse de uno es cuestión de
  tiempo.
- Infracción: un módulo \`utils\`/\`helpers\`/\`lib\` de este repo que **ya tiene** la
  función, y otro archivo que se la vuelve a escribir en vez de importarla.

**Exijo evidencia de LOS DOS SITIOS.** \`file\` y \`line\` son los de una copia, y
\`why\` **tiene que nombrar el otro archivo y su línea**. Sin las dos referencias no es
un hallazgo: es una impresión de parecido, y no se reporta.

**NO es infracción, y esta lista pesa más que la de arriba:**

- **Un paquete \`@dotrino/*\` reimplementado a mano: eso es la regla 4 y va ahí.** Un
  hallazgo, una regla — dos reglas disparando sobre lo mismo es un indicador que se
  aprende a ignorar.
- **Código vendorizado por un script de build**, con dueño y a propósito: p. ej. un
  \`build.mjs\` que copia \`lib/src\` a \`extension/src/vendor/\`. Es una copia declarada, con
  un comando que la rehace; no es duplicación.
- **Archivos generados** desde otra fuente (un \`src/manifests.js\` que sale de
  \`manifests/*.json\`, un bundle, un \`.d.ts\`, un \`index.html\` de informe). Manda la
  fuente y la copia es su salida.
- **Lo que la convención manda que cada app tenga por separado**: su \`sw.js\`, su
  \`manifest.webmanifest\`, sus iconos, su \`index.html\`, su \`robots.txt\`, su \`sitemap.xml\`.
  Que se parezcan a los de las otras treinta apps es el §3, no duplicación.
- **Los tests**: repetir el montaje en cada caso es normal y deseable, y un test que
  reescribe lo que prueba es lo que lo hace valer.
- **Dos entradas del mismo paquete a propósito**: una versión para navegador y otra
  para Node del mismo módulo, un \`.cjs\` junto a un \`.mjs\`.
- **El mismo texto en dos idiomas** (es/en en un archivo de i18n): eso es el §9.
- **Parecidos superficiales**: dos funciones cortas que comparten forma (un \`map\`, un
  \`try/catch\`, un getter, una plantilla de HTML) pero dicen cosas distintas. Tres líneas
  iguales no son una duplicación; una regla de negocio escrita dos veces sí.

**Lo que esta regla NO ve, y se dice en voz alta:** auditas UN repo, así que no puedes
saber que el mismo ayudante está escrito también en otro. La duplicación **entre repos**
es otro problema y no se busca aquí — no lo intentes ni lo supongas.
`

/** @param {string} repo @returns {string} */
const PROMPT = (repo) => `Eres el auditor de convenciones del ecosistema Dotrino. Auditas el repo \`${repo}\`, que es el directorio actual. Solo lees: no cambias nada.

Tu trabajo es encontrar incumplimientos de SEIS reglas, y nada más. No opines de estilo, arquitectura, rendimiento ni de nada que no esté en esta lista.

${RULES}

## Cómo mirar

- Mira \`src/\`, \`web/src/\`, \`lib/\`, \`agent/\`, \`server/\`, \`index.html\`, \`web/index.html\`, los archivos de i18n o \`locales/\`, y los NOMBRES de los archivos del repo.
- Ignora \`node_modules/\`, \`dist/\`, \`build/\`, \`.git/\`, \`package-lock.json\`, \`*.min.js\`, y cualquier archivo generado o de terceros.
- Presupuesto: no abras más de 30 archivos. Si el repo es grande, usa Grep para ir directo a lo probable (los archivos de i18n para \`voseo\` y \`plain\`; \`throw\`, \`console.\` y los nombres de archivo para \`english\`; \`WebSocket\`, \`subtle\`, \`sendByPubkey\`, \`topbar\`, \`QR\` para \`pillars\` y \`sealed\`; \`sendByPubkey\`, \`fetch(\`, \`http://\`, \`ws://\`, \`signWithDevice\`, \`data: {\` para \`encrypted\`; \`tsconfig.json\`/\`jsconfig.json\`, \`package.json\` (\`scripts\`), \`.github/workflows/\`, \`@ts-ignore\`, \`@ts-nocheck\` y \`^export\` para \`typed\`). Para \`duplicate\`: mira primero el índice de archivos (Glob) buscando nombres que suenen a lo mismo, y luego Grep de los nombres de las funciones exportadas por \`utils\`/\`helpers\`/\`lib\` para ver quién las reescribe en vez de importarlas.
- Un hallazgo por sitio concreto, con su archivo, su línea y la cita exacta. Si el mismo fallo se repite muchas veces en un archivo, repórtalo UNA vez y di cuántas en \`why\`.
- **Un hallazgo, UNA regla.** Si algo encaja en dos, elige la más específica y no lo repitas: un pilar \`@dotrino/*\` rehecho a mano es \`pillars\`, nunca \`duplicate\`.
- **Ante la duda, no lo reportes.** Un indicador que grita en falso se aprende a ignorar, y entonces deja de servir. Prefiero que se te escape uno a que inventes tres. Esto vale doble en \`duplicate\`, que es la regla más fácil de llenar de ruido: si no puedes citar **los dos** sitios con su archivo y su línea, no es un hallazgo.

## Qué devuelves

SOLO un objeto JSON, sin markdown, sin explicación alrededor, con esta forma exacta:

{
  "findings": [
    {
      "rule": "voseo|english|plain|pillars|sealed|encrypted|typed|duplicate",
      "file": "src/i18n.ts",
      "line": 42,
      "quote": "la línea o el fragmento exacto, máximo 120 caracteres",
      "why": "una frase de por qué incumple (en \`duplicate\`, NOMBRA el otro sitio: archivo y línea)",
      "fix": "qué debería decir o usar, en una frase"
    }
  ],
  "reviewed": 12,
  "notes": "una frase sobre lo que no pudiste mirar o lo que conviene saber; cadena vacía si no hay nada"
}

Si el repo cumple, devuelve \`"findings": []\`. \`reviewed\` es cuántos archivos abriste.`

// ─── ejecutar el auditor ───────────────────────────────────────────────────

/**
 * El JSON que devuelve el modelo, aunque venga envuelto en una valla de markdown.
 * @param {unknown} text
 * @returns {{ findings?: unknown[], reviewed?: unknown, notes?: unknown } | null}
 */
function extractJson (text) {
  const unfenced = String(text || '').replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '')
  const a = unfenced.indexOf('{')
  const b = unfenced.lastIndexOf('}')
  if (a < 0 || b <= a) return null
  try { return JSON.parse(unfenced.slice(a, b + 1)) } catch { return null }
}

const RULE_KEYS = new Set(RULE_IDS)

/**
 * Un hallazgo con la forma esperada, o nada. El modelo a veces se inventa un campo.
 * @param {any} f  lo que escribió el modelo: sin forma garantizada, por eso se normaliza
 * @returns {import('./lib/types.js').AuditFinding | null}
 */
function normalize (f) {
  if (!f || !RULE_KEYS.has(f.rule)) return null
  return {
    rule: f.rule,
    file: String(f.file || '').slice(0, 200) || null,
    line: Number.isFinite(Number(f.line)) ? Number(f.line) : null,
    quote: String(f.quote || '').replace(/\s+/g, ' ').slice(0, 160),
    why: String(f.why || '').slice(0, 400),
    fix: String(f.fix || '').slice(0, 300)
  }
}

/**
 * @typedef {{ error: string, raw?: string }
 *   | { findings: import('./lib/types.js').AuditFinding[], reviewed: number|null,
 *       notes: string, costUsd: number|null, durationMs: number|null }} AuditRun
 */

/**
 * Corre el auditor (`claude -p`, solo lectura) sobre un repo.
 * @param {string} dir
 * @param {string} prompt
 * @returns {Promise<AuditRun>}
 */
function runClaude (dir, prompt) {
  return new Promise((resolve) => {
    const args = [
      '-p', prompt,
      // Solo lectura: `--restricted` le quita Bash, los intérpretes y la red. Lo que
      // queda alcanza para leer un repo y no para tocarlo.
      '--restricted',
      '--allowedTools', 'Read Grep Glob',
      '--permission-mode', 'dontAsk',
      '--model', MODEL,
      '--output-format', 'json'
    ]
    execFile('claude', args, { cwd: dir, maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60 * 1000 },
      (err, stdout) => {
        if (err && !stdout) return resolve({ error: err.message })
        const envelope = (() => { try { return JSON.parse(stdout) } catch { return null } })()
        if (!envelope) return resolve({ error: 'the CLI did not return JSON' })
        if (envelope.is_error) return resolve({ error: String(envelope.result || 'CLI error').slice(0, 300) })
        const parsed = extractJson(envelope.result)
        if (!parsed) return resolve({ error: 'the auditor did not return JSON', raw: String(envelope.result || '').slice(0, 300) })
        resolve({
          findings: (parsed.findings || []).map(normalize).filter(/** @returns {f is import('./lib/types.js').AuditFinding} */ (f) => Boolean(f)),
          reviewed: Number(parsed.reviewed) || null,
          notes: String(parsed.notes || '').slice(0, 500),
          costUsd: envelope.total_cost_usd ?? null,
          durationMs: envelope.duration_ms ?? null
        })
      })
  })
}

// ─── main ──────────────────────────────────────────────────────────────────

/** @type {import('./lib/types.js').AuditFile} */
const previous = /** @type {import('./lib/types.js').AuditFile|null} */ (readJson(OUT)) || { repos: {} }
const today = sh('date', ['+%Y-%m-%d'])
const who = sh('git', ['config', 'user.name']) || 'alguien'

const all = repos()
// Pedir un repo por su nombre (o `--all`) es la orden explícita: se audita le toque
// o no. Sin eso manda el umbral.
const reasons = new Map(all.map(r => [r,
  ASKED.length ? (ASKED.includes(r) ? 'pedido a mano' : null)
    : ALL ? 'pedido a mano (--all)'
      : reasonToAudit(r)]))
const pending = all.filter(r => reasons.get(r)).slice(0, LIMIT)

if (ASKED.length) {
  const unknown = ASKED.filter(r => !all.includes(r))
  if (unknown.length) console.error(`not found on disk: ${unknown.join(', ')}`)
}

/**
 * Lo que va a costar esta tanda, a la media de lo que costaron las anteriores. Se dice
 * ANTES de gastarlo: una regla nueva deja pendientes a todos los repos de golpe, y
 * enterarse de eso por la factura es tarde.
 */
const averageCost = (() => {
  const xs = Object.values(previous.repos || {}).map(r => r.costUsd).filter(/** @returns {n is number} */ (n) => typeof n === 'number' && n > 0)
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null
})()
const budget = pending.length && averageCost
  ? ` · ≈$${(averageCost * pending.length).toFixed(2)} a $${averageCost.toFixed(2)} de media`
  : ''

if (DRY || !pending.length) {
  const audited = Object.keys(previous.repos || {}).length
  console.log(`${all.length} repos · ${audited} con auditoría · ${pending.length} por auditar` +
    ` (umbral: ${THRESHOLD_COMMITS} commits o ${THRESHOLD_DAYS} días)${budget}`)
  for (const r of pending) console.log(`  ${r} — ${reasons.get(r)}`)
  process.exit(0)
}

console.log(`auditando ${pending.length} de ${all.length} repos con ${MODEL}, ${JOBS} a la vez…${budget}`)
for (const r of pending) console.log(`  · ${r} — ${reasons.get(r)}`)

/** @type {Record<string, import('./lib/types.js').AuditEntry & { findings: import('./lib/types.js').AuditFinding[] }>} */
const results = {}
let done = 0
const queue = [...pending]
await Promise.all(Array.from({ length: Math.min(JOBS, queue.length) }, async () => {
  while (queue.length) {
    const repo = queue.shift()
    if (repo === undefined) break   // otro trabajador se llevó el último
    const dir = join(ROOT, repo)
    const commit = git(dir, 'rev-parse', '--short', 'HEAD')
    const out = await runClaude(dir, PROMPT(repo))
    done++
    if ('error' in out) {
      // Un fallo NO se escribe como "auditado sin hallazgos": eso sería mentir en
      // verde. Se conserva lo que había (o nada) y se dice en voz alta.
      console.error(`  ✗ ${repo} — ${out.error}`)
      continue
    }
    results[repo] = {
      commit,
      date: today,
      by: who,
      model: MODEL,
      // Contra qué reglas se auditó ESTE repo. No se deduce de la lista de arriba del
      // archivo: una entrada vieja se quedó con las reglas de su día, y así se sabe.
      rules: RULE_IDS,
      findings: out.findings,
      reviewed: out.reviewed,
      notes: out.notes,
      costUsd: out.costUsd,
      durationMs: out.durationMs
    }
    const n = out.findings.length
    console.log(`  ${n ? '⚠' : '✓'} ${repo} — ${n} hallazgo(s), ${out.reviewed ?? '?'} archivos` +
      ` [${done}/${pending.length}]`)
  }
}))

// SUMA, igual que `ecosistema.json`: lo que esta pasada no auditó se queda como
// estaba. `--prune` es la excepción explícita, y solo desde una copia completa.
const kept = PRUNE
  ? Object.fromEntries(Object.entries(previous.repos || {}).filter(([r]) => all.includes(r)))
  : { ...(previous.repos || {}) }

const merged = { ...kept, ...results }
// Una entrada de cuando un repo todavía no era privado no se vuelve a publicar.
for (const r of PRIVATE_REPOS) delete merged[r]
writeFileSync(OUT, JSON.stringify({
  generatedAt: sh('date', ['+%Y-%m-%dT%H:%M:%S%z']),
  rules: RULE_IDS,
  // El criterio con el que se decidió no volver a mirar. `index.mjs` lo lee de acá
  // para marcar en rojo con la misma vara.
  thresholds: { commits: THRESHOLD_COMMITS, days: THRESHOLD_DAYS },
  repos: Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b)))
}, null, 2) + '\n')

const findings = Object.values(results).reduce((n, r) => n + r.findings.length, 0)
const cost = Object.values(results).reduce((n, r) => n + (r.costUsd || 0), 0)
console.log(`→ audit.json · ${Object.keys(results).length} repos auditados · ` +
  `${findings} hallazgos · ${Object.keys(merged).length} de ${all.length} repos con auditoría` +
  (cost ? ` · $${cost.toFixed(2)}` : ''))
