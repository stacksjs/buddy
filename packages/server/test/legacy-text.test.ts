import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspaceDiff } from '../src/diff'
import { decodePatch, decodeText } from '../src/legacy-text'
import { respondWorkspaceFile } from '../src/workspace-files'

// Encoded outside JavaScript, which can only write UTF-8.
const chinese = '第一章 你好,世界。这是一个用来测试编码的中文文件。\n他们说今天的天气很好,我们可以出去走走。\n'
const chineseBytes = Buffer.from('tdrSu9XCIMTjusMsysC956Gj1eLKx9K7uPbTw8C0suLK1LHgwuu1xNbQzsTOxLz+oaMKy/vDx8u1vfHM7LXEzOzG+LrcusMsztLDx7/J0tSz9sil19/X36GjCg==', 'base64')
const korean = '안녕하세요. 이것은 인코딩을 시험하는 한국어 파일입니다.\n오늘은 날씨가 좋습니다. 우리는 산책을 할 수 있습니다.\n'
const koreanBytes = Buffer.from('vsiz58fPvLy/5C4gwMywzcC6IMDOxNq1+cC7IL3Dx+jHz7TCIMfRsbm+7iDGxMDPwNS0z7TZLgq/wLTDwLogs6++vrChIMHBvcC0z7TZLiC/7LiutMIgu+rDpcC7IMfSILz2IMDWvcC0z7TZLgo=', 'base64')
const latinBytes = Buffer.from('yWzodmU6IGxhIGZvcup0IOl0YWl0IHRy6HMgYmVsbGUsIG/5IOp0ZXMtdm91cyBhbGzpcyBjZXQg6XTpPwpE6WrgIHZ1IOAgY/R06SBkdSBjaOJ0ZWF1Lgo=', 'base64')

it('reads Chinese and Korean text, and leaves UTF-8 alone', () => {
  expect(decodeText(chineseBytes)).toBe(chinese)
  expect(decodeText(koreanBytes)).toBe(korean)
  expect(decodeText(Buffer.from(chinese))).toBe(chinese)
})

it('does not turn accented Latin-1 text or binary data into Chinese', () => {
  expect(decodeText(latinBytes)).toBeNull()
  expect(decodeText(Buffer.from([0xFF, 0xFE, 0xFD, 0x20]))).toBeNull()
})

it('allows a preview to end inside a character', () => {
  const cut = chineseBytes.subarray(0, 13)
  expect(decodeText(cut)).toBeNull()
  expect(chinese.startsWith(decodeText(cut, true)!)).toBe(true)
})

it('decodes each file in a patch by its own encoding', () => {
  const patch = Buffer.concat([
    Buffer.from('diff --git a/a.txt b/a.txt\n+'), chineseBytes,
    Buffer.from('diff --git a/b.txt b/b.txt\n+'), koreanBytes,
    Buffer.from('diff --git a/c.txt b/c.txt\n+caf\u00E9\n'),
  ])
  expect(decodePatch(patch)).toBe(`diff --git a/a.txt b/a.txt\n+${chinese}diff --git a/b.txt b/b.txt\n+${korean}diff --git a/c.txt b/c.txt\n+caf\u00E9\n`)
})

it('shows a GBK file in the file preview and in Changes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-legacy-text-'))
  try {
    const git = (...args: string[]) => Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd: root })
    git('init', '-q')
    writeFileSync(join(root, 'novel.txt'), chineseBytes)
    git('add', '.')
    git('commit', '-qm', 'start')
    writeFileSync(join(root, 'novel.txt'), Buffer.concat([chineseBytes, chineseBytes]))

    const url = new URL('http://localhost/workspace-files/preview?path=novel.txt')
    expect(await (await respondWorkspaceFile(root, url, new Request(url))).json()).toMatchObject({ kind: 'text', text: chinese + chinese })
    expect((await workspaceDiff(root)).patch).toContain('+' + chinese.split('\n')[0])
  }
  finally { rmSync(root, { recursive: true, force: true }) }
})
