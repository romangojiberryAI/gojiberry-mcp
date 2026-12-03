import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { test } from 'node:test'

import { SKILL_CONTENT, SKILL_DESCRIPTION } from '../plugins/dsh-gojiberry/lib/skill.js'

// Snapshot of the names in `gojiberry tools --json` against https://mcp.gojiberry.ai/mcp.
// Update it when the server adds or renames tools.
const TOOL_NAMES = JSON.parse(await readFile(new URL('./fixtures/tool-names.json', import.meta.url), 'utf8'))
const VERBS = new Set(TOOL_NAMES.map((name) => name.split('_')[0]))

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8')

const DOCS = {
  'skills/gojiberry/SKILL.md': await read('skills/gojiberry/SKILL.md'),
  'GEMINI.md': await read('GEMINI.md'),
  'README.md': await read('README.md'),
  'plugins/dsh-gojiberry/README.md': await read('plugins/dsh-gojiberry/README.md'),
  'plugins/dsh-gojiberry/lib/skill.js': SKILL_CONTENT,
}

/** Backticked snake_case words that start like a tool name, e.g. `search_leads`. */
function toolMentions(text) {
  return [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((match) => match[1]).filter((word) => VERBS.has(word.split('_')[0]))
}

for (const [path, text] of Object.entries(DOCS)) {
  test(`${path} only names tools the server has`, () => {
    const unknown = [...new Set(toolMentions(text))].filter((name) => !TOOL_NAMES.includes(name))
    assert.deepEqual(unknown, [])
  })
}

test('the README lists every tool', () => {
  const listed = new Set(toolMentions(DOCS['README.md']))
  assert.deepEqual(TOOL_NAMES.filter((name) => !listed.has(name)), [])
})

test('the skills share one description', async () => {
  const skill = DOCS['skills/gojiberry/SKILL.md']
  const description = skill.match(/^description: (.+)$/m)?.[1]
  assert.equal(description, SKILL_DESCRIPTION)
  assert.ok(description.length <= 1024)
  const metadata = JSON.parse(skill.match(/^metadata: (.+)$/m)[1])
  assert.equal(metadata.openclaw.primaryEnv, 'GOJIBERRY_API_KEY')
})

test('the root SKILL.md, read by `openclaw skills install git:`, matches skills/gojiberry/SKILL.md', async () => {
  const expected = DOCS['skills/gojiberry/SKILL.md'].replaceAll('{baseDir}/scripts/', '{baseDir}/skills/gojiberry/scripts/')
  assert.equal(await read('SKILL.md'), expected)
})

for (const dir of ['', 'skills/gojiberry/']) {
  test(`${dir}SKILL.md only points at files that exist`, async () => {
    const paths = [...(await read(`${dir}SKILL.md`)).matchAll(/\{baseDir\}\/(\S+)/g)].map((match) => match[1])
    assert.ok(paths.length > 0)
    for (const path of paths) await access(new URL(`../${dir}${path}`, import.meta.url))
  })
}

test('Cursor loads the skill from skills/, not the root copy', async () => {
  const cursor = JSON.parse(await read('.cursor-plugin/plugin.json'))
  assert.equal(cursor.skills, './skills/')
})

test('manifests share one version where they ship together', async () => {
  const cursor = JSON.parse(await read('.cursor-plugin/plugin.json'))
  const gemini = JSON.parse(await read('gemini-extension.json'))
  assert.equal(cursor.version, gemini.version)
})
