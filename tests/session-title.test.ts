import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compareSessionPriority, sessionTitle } from '../src/client/session-title.ts'

test('需关注优先按状态分级，同级按最近活动排序，无时间排在后面', () => {
  const session = (title: string, activityAt?: number) => ({ slot: 1 as const, title, paneTitle: '', activityAt })
  const values = [
    session('✅ ready', 900), session('❓ old', 100), session('❌ error', 300),
    session('⏳ busy', 800), session('⏸ recent', 400), session('⚠ unknown-time'), session('plain', 1000),
  ]
  assert.deepEqual(values.sort(compareSessionPriority).map(value => value.title), [
    '⏸ recent', '❌ error', '❓ old', '⚠ unknown-time', '⏳ busy', '✅ ready', 'plain',
  ])
  assert.equal(compareSessionPriority(session('⏳ a', 100), session('✳ b', 100)), 0)
})
test('session title presentation replaces launcher markers without changing the source title', () => {
  for (const [marker, mark] of [['✅', 'ready'], ['⏳', 'busy'], ['✳', 'busy'], ['❓', 'attention'], ['⚠️', 'attention'], ['❌', 'error']] as const) {
    const session = { slot: 3 as const, title: `${marker} | 3 | runtime-source-update`, paneTitle: '' }
    const original = { ...session }
    assert.deepEqual(sessionTitle(session), { text: 'runtime-source-update', mark, label: { ready: '标题标记：就绪', busy: '标题标记：处理中', attention: '标题标记：需关注', error: '标题标记：异常' }[mark] })
    assert.deepEqual(session, original)
  }
})
test('等待交互标记归入需关注，并移除截图中的状态及槽位前缀', () => {
  for (const marker of ['⏸', '⏸️']) {
    const title = `${marker} | 1 | 日报定时权限灰度限制`
    for (const session of [{ slot: 1 as const, title, paneTitle: '' }, { slot: 1 as const, title: '', paneTitle: title }]) {
      const original = { ...session }
      assert.deepEqual(sessionTitle(session), { text: '日报定时权限灰度限制', mark: 'attention', label: '标题标记：需关注' })
      assert.deepEqual(session, original)
    }
  }
  assert.equal(sessionTitle({ slot: 1, title: '排查 ⏸ 标记', paneTitle: '' }).mark, 'unknown')
})
test('plain titles remain unknown, and task words cannot manufacture approval or execution state', () => {
  for (const title of ['知识图谱修复', 'working on approvals', '✅ release checks passed', 'file | name | with separators']) {
    const result = sessionTitle({ slot: 1, title, paneTitle: '' })
    // An actual leading marker is presentation metadata; words alone carry no state.
    assert.equal(result.mark, title.startsWith('✅') ? 'ready' : 'unknown')
    assert.equal(result.text, title.startsWith('✅') ? 'release checks passed' : title)
  }
  assert.equal(sessionTitle({ slot: 1, title: '❓ | 2 | another slot', paneTitle: '' }).text, '2 | another slot')
})
test('title fallback handles empty metadata and removes only the actual slot prefix', () => {
  assert.deepEqual(sessionTitle({ slot: 4, title: '', paneTitle: '✳ 操作日志检索' }), { text: '操作日志检索', mark: 'busy', label: '标题标记：处理中' })
  assert.deepEqual(sessionTitle({ slot: 2, title: '✅ | 2 |', paneTitle: '备用标题' }), { text: '备用标题', mark: 'ready', label: '标题标记：就绪' })
  assert.deepEqual(sessionTitle({ slot: 5, title: '', paneTitle: '' }), { text: '未命名会话', mark: 'unknown', label: '会话' })
  assert.equal(sessionTitle({ slot: 1, title: '  cc1 | 发布流水线 | 验证  ', paneTitle: '' }).text, '发布流水线 | 验证')
})
