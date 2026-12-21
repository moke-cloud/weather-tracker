import { useEffect, useState } from 'react'

/**
 * 「次の自動更新」の残り時間。
 * 毎秒の再描画をこの小さな部品だけに閉じ込める (親で秒を数えると、
 * グラフを含む画面全体が毎秒描き直される)。
 */
export function RefreshCountdown({ nextAt }: { nextAt: number }) {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const tick = () => setNow(Date.now())
    const timer = setInterval(tick, 1000)
    // 裏に回っている間はタイマーが間引かれるので、戻ったときに合わせ直す
    document.addEventListener('visibilitychange', tick)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [])

  const remaining = Math.max(0, nextAt - now)
  const minutes = Math.floor(remaining / 60_000)
  const seconds = Math.floor((remaining % 60_000) / 1000)

  return (
    <div className="nums text-xs text-ink-subtle">
      次の自動更新: {minutes}:{String(seconds).padStart(2, '0')}
    </div>
  )
}
