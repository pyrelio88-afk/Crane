// Node-only source contracts. These do not replace Android, Apple, GTK or WinUI device tests.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { paths } from './paths.mjs'

const root = new URL('../../', import.meta.url)
const dirs = {
  A: ['android/app/src/main/java/ai/crane/android'],
  I: ['apple/App/Shared', 'apple/App/Mac', 'apple/App/iOS'],
  L: ['native/linux/crane-app/src'],
  W: ['native/windows/src/Crane.App'],
}
function readPlatform(platform) {
  return dirs[platform].flatMap(path => {
    const folder = new URL(path + '/', root)
    return readdirSync(folder).filter(f => /\.(swift|kt|rs|cs)$/.test(f) && !/glyph_?paths/i.test(f))
      .map(file => readFileSync(new URL(file, folder), 'utf8'))
  }).join('\n')
}

test('generated geometry exactly matches the shared source', () => {
  execFileSync(process.execPath, [fileURLToPath(new URL('generate.mjs', import.meta.url)), '--check'])
})

for (const platform of Object.keys(dirs)) {
  test(platform + ': each emitted mark is referenced; no residual font or system icon slots', () => {
    const code = readPlatform(platform)
    assert.doesNotMatch(code, /[✓✕✗◉☺⚡⚙⋯◐○●◆◌▲▼🔒📌]|"‹ |"›"|" [↑↓]"|\("•",|UIImage\(systemName:|systemItem: \.compose|[-]symbolic"/u)
    for (const [name, [targets]] of Object.entries(paths)) {
      if (!targets.includes(platform)) continue
      const token = platform === 'I' ? '.' + name[0].toLowerCase() + name.slice(1) :
        (platform === 'L' ? 'Glyph::' : 'Glyph.') + name
      assert(code.includes(token), 'orphan glyph: ' + token)
    }
  })
}

test('icon-only actions and state information have nonvisual equivalents', () => {
  const android = readPlatform('A')
  for (const label of ['More actions for $title', 'More conversation actions', 'Remove attachment',
    'Waiting for result', 'Succeeded', 'Failed', 'Expand', 'Collapse', 'Ahead', 'Behind']) assert(android.includes(label))
  const apple = readPlatform('I')
  for (const label of ['已置顶', '已处理', '运行中', '项待审批', '群聊', '新建会话']) assert(apple.includes(label))
  const linux = readPlatform('L')
  for (const label of ['跳到最早', '回到最新', '新建会话']) assert(linux.includes('Property::Label("' + label + '")'))
  assert(linux.includes('set_accessible_description(&state)'))
  const windows = readPlatform('W')
  assert(windows.includes('AutomationProperties.SetName(t, status'))
  assert(windows.includes('（已锁定）'))
})
