// Safe system clipboard writer using child_process.spawn (no shell interpolation).
import { spawn } from 'node:child_process'

const MAX_CLIPBOARD_LENGTH = 8192

export type ClipboardWriter = (text: string) => Promise<{ ok: boolean; error?: string }>

function runClipboardCommand(cmd: string, args: readonly string[], text: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (!settled) {
        settled = true
        resolve(ok)
      }
    }
    try {
      const child = spawn(cmd, [...args], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
      const timer = setTimeout(() => {
        child.kill()
        finish(false)
      }, 3000)
      child.on('error', () => {
        clearTimeout(timer)
        finish(false)
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        finish(code === 0)
      })
      child.stdin.end(text, 'utf8')
    } catch {
      finish(false)
    }
  })
}

export const defaultClipboardWriter: ClipboardWriter = async (text) => {
  if (typeof text !== 'string' || !text.length) {
    return { ok: false, error: '复制内容为空' }
  }
  if (text.length > MAX_CLIPBOARD_LENGTH) {
    return { ok: false, error: '复制内容超出长度限制' }
  }

  if (process.platform === 'darwin') {
    const ok = await runClipboardCommand('pbcopy', [], text)
    return ok ? { ok: true } : { ok: false, error: 'pbcopy 执行失败' }
  }

  if (process.platform === 'win32') {
    const ok = await runClipboardCommand('clip', [], text)
    return ok ? { ok: true } : { ok: false, error: 'clip 执行失败' }
  }

  // Linux: try Wayland then X11 utilities.
  for (const [cmd, args] of [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']]
  ] as const) {
    if (await runClipboardCommand(cmd, args, text)) {
      return { ok: true }
    }
  }

  return { ok: false, error: '当前系统未找到可用剪贴板工具' }
}
