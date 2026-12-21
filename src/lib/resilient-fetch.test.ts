import { describe, it, expect, vi, afterEach } from 'vitest'
import { fetchJson, fetchText, NonRetryableError } from './resilient-fetch'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('fetchJson', () => {
  it('成功時は JSON を返す', async () => {
    const mock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }))
    vi.stubGlobal('fetch', mock)
    const result = await fetchJson<{ ok: boolean }>('https://example.test/a')
    expect(result.ok).toBe(true)
    expect(mock).toHaveBeenCalledTimes(1)
  })

  it('ネットワークエラーは再試行して回復する', async () => {
    const mock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('network error'))
      .mockRejectedValueOnce(new TypeError('network error'))
      .mockResolvedValue(jsonResponse({ ok: true }))
    vi.stubGlobal('fetch', mock)
    const result = await fetchJson<{ ok: boolean }>('https://example.test/a', {
      retries: 2,
      backoffMs: 1,
    })
    expect(result.ok).toBe(true)
    expect(mock).toHaveBeenCalledTimes(3)
  })

  it('5xx は再試行し、全滅なら throw', async () => {
    const mock = vi.fn().mockResolvedValue(jsonResponse({}, 503))
    vi.stubGlobal('fetch', mock)
    await expect(
      fetchJson('https://example.test/a', { retries: 2, backoffMs: 1 })
    ).rejects.toThrow('HTTP 503')
    expect(mock).toHaveBeenCalledTimes(3)
  })

  it('404 は再試行せず即座に NonRetryableError', async () => {
    const mock = vi.fn().mockResolvedValue(jsonResponse({}, 404))
    vi.stubGlobal('fetch', mock)
    await expect(
      fetchJson('https://example.test/a', { retries: 2, backoffMs: 1 })
    ).rejects.toBeInstanceOf(NonRetryableError)
    expect(mock).toHaveBeenCalledTimes(1)
  })

  it('429 (rate limit) は再試行する', async () => {
    const mock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, 429))
      .mockResolvedValue(jsonResponse({ ok: true }))
    vi.stubGlobal('fetch', mock)
    const result = await fetchJson<{ ok: boolean }>('https://example.test/a', {
      retries: 1,
      backoffMs: 1,
    })
    expect(result.ok).toBe(true)
    expect(mock).toHaveBeenCalledTimes(2)
  })

  it('タイムアウトすると AbortSignal で中断され、リトライ後に throw', async () => {
    const mock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError'))
          )
        })
    )
    vi.stubGlobal('fetch', mock)
    await expect(
      fetchJson('https://example.test/slow', {
        timeoutMs: 20,
        retries: 1,
        backoffMs: 1,
      })
    ).rejects.toThrow()
    expect(mock).toHaveBeenCalledTimes(2)
  })
})

describe('本文の読み込み', () => {
  it('応答の先頭だけ届いて本文が止まっても、タイムアウトで打ち切る', async () => {
    // 本文が永遠に終わらない応答 (中断されたら読み込みを失敗させる)
    const mock = vi.fn((_url: string, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () =>
            controller.error(new DOMException('aborted', 'AbortError'))
          )
        },
      })
      return Promise.resolve(new Response(body, { status: 200 }))
    })
    vi.stubGlobal('fetch', mock)
    await expect(
      fetchJson('https://example.test/stalled', { timeoutMs: 20, retries: 1, backoffMs: 1 })
    ).rejects.toThrow()
    expect(mock).toHaveBeenCalledTimes(2)
  })
})

describe('fetchText', () => {
  it('成功時は本文をそのまま返す', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('2026-12-20T21:40:00+09:00\n')))
    expect(await fetchText('https://example.test/t')).toBe('2026-12-20T21:40:00+09:00\n')
  })

  it('5xx は再試行し、全滅なら throw', async () => {
    const mock = vi.fn().mockResolvedValue(new Response('', { status: 503 }))
    vi.stubGlobal('fetch', mock)
    await expect(
      fetchText('https://example.test/t', { retries: 1, backoffMs: 1 })
    ).rejects.toThrow('HTTP 503')
    expect(mock).toHaveBeenCalledTimes(2)
  })
})
