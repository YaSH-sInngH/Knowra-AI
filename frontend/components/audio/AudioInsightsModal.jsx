'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, Clipboard, RefreshCw, Sparkles, X } from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import Cookies from 'js-cookie'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { API_BASE_URL } from '@/lib/ApiSlice'
import { redirectToAuthUnlessOnSignIn } from '@/lib/authRedirect'
import { LumaSpin } from '@/components/ui/luma-spin'

/**
 * Reads insights SSE stream: each event is `data: <json-stringified chunk>` or error object.
 * Returns assembled Markdown text from the model.
 */
async function readInsightsSseStream(response, { signal, onChunk } = {}) {
  if (!response.body) throw new Error('No response body')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let carry = ''
  let assembled = ''

  const handlePayload = (payload) => {
    let parsed
    try {
      parsed = JSON.parse(payload)
    } catch {
      return
    }
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof parsed.code === 'string' &&
      typeof parsed.message === 'string'
    ) {
      throw new Error(parsed.message || parsed.code)
    }
    if (typeof parsed === 'string') {
      assembled += parsed
      onChunk?.(parsed, assembled)
    }
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      if (done) break
      carry += decoder.decode(value, { stream: true })

      let sep
      while ((sep = carry.indexOf('\n\n')) !== -1) {
        const block = carry.slice(0, sep)
        carry = carry.slice(sep + 2)
        for (const line of block.split('\n')) {
          if (line.startsWith('data: ')) handlePayload(line.slice(6))
        }
      }
    }
    carry += decoder.decode()
    if (carry) {
      for (const line of carry.split('\n')) {
        if (line.startsWith('data: ')) handlePayload(line.slice(6))
      }
    }
  } finally {
    reader.releaseLock?.()
  }

  const trimmed = assembled.trim()
  if (!trimmed) throw new Error('Empty insights response')
  return trimmed
}

async function copyTextToClipboard(text) {
  if (typeof window === 'undefined') return false
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* fall through */
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0'
    document.body.appendChild(ta)
    ta.focus()
    ta.select()
    ta.setSelectionRange(0, text.length)
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

function InsightsSkeleton() {
  return (
    <div className="space-y-6 animate-pulse">
      <div className="space-y-2">
        <div className="h-4 w-24 rounded bg-zinc-200 dark:bg-zinc-700" />
        <div className="h-3 w-full rounded bg-zinc-100 dark:bg-zinc-800" />
        <div className="h-3 w-[92%] rounded bg-zinc-100 dark:bg-zinc-800" />
        <div className="h-3 w-4/5 rounded bg-zinc-100 dark:bg-zinc-800" />
      </div>
      <div className="space-y-2">
        <div className="h-4 w-32 rounded bg-zinc-200 dark:bg-zinc-700" />
        <div className="flex flex-wrap gap-2">
          <div className="h-7 w-20 rounded-full bg-zinc-100 dark:bg-zinc-800" />
          <div className="h-7 w-24 rounded-full bg-zinc-100 dark:bg-zinc-800" />
          <div className="h-7 w-16 rounded-full bg-zinc-100 dark:bg-zinc-800" />
        </div>
      </div>
    </div>
  )
}

export default function AudioInsightsModal({ documentId, isOpen, onClose }) {
  const { t } = useTranslation()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [insightsMarkdown, setInsightsMarkdown] = useState('')
  const [copied, setCopied] = useState(false)

  const abortRef = useRef(null)

  const authHeaders = useMemo(() => {
    const token = Cookies.get('access_token')
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }
  }, [])

  const fetchInsights = useCallback(
    async (regenerate) => {
      if (!documentId) return
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller

      setLoading(true)
      setError(null)
      setInsightsMarkdown('')
      setCopied(false)

      try {
        const res = await fetch(`${API_BASE_URL}/audio/${documentId}/insights`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ regenerate, response_language: i18n.language }),
          signal: controller.signal,
        })
        if (res.status === 401) {
          redirectToAuthUnlessOnSignIn({ notice: 'session_ended' })
          return
        }
        if (!res.ok) {
          let message = `Request failed (HTTP ${res.status})`
          try {
            const j = await res.json()
            message =
              j?.detail?.message ||
              (typeof j?.detail === 'string' ? j.detail : null) ||
              j?.message ||
              message
          } catch {
            /* ignore */
          }
          throw new Error(message)
        }

        await readInsightsSseStream(res, {
          signal: controller.signal,
          onChunk: (delta) => {
            setInsightsMarkdown((prev) => prev + delta)
          },
        })
      } catch (e) {
        if (e?.name === 'AbortError') return
        setError(e?.message || 'Failed to load insights')
        setInsightsMarkdown('')
      } finally {
        setLoading(false)
      }
    },
    [documentId, authHeaders]
  )

  useEffect(() => {
    if (!isOpen || !documentId) return
    fetchInsights(false)
    return () => {
      abortRef.current?.abort()
    }
  }, [isOpen, documentId, fetchInsights])

  useEffect(() => {
    const h = (e) => {
      if (e.key === 'Escape') onClose?.()
    }
    if (isOpen) window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [isOpen, onClose])

  const onRegenerate = () => fetchInsights(true)

  const onRetry = () => fetchInsights(false)

  const onCopyAll = useCallback(async () => {
    const text = insightsMarkdown.trim()
    if (!text) return
    const ok = await copyTextToClipboard(text)
    if (!ok) return
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }, [insightsMarkdown])

  if (!isOpen) return null

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
      <button
        type="button"
        aria-label="Close insights modal overlay"
        onClick={onClose}
        className="absolute inset-0 bg-black/40"
      />
      <div className="relative w-full max-w-2xl max-h-[85vh] flex flex-col rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-xl overflow-hidden">
        <div className="flex items-start justify-between gap-3 px-5 pt-5 pb-4 border-b border-zinc-200 dark:border-zinc-700 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-violet-500/25 bg-violet-500/10">
              <Sparkles className="h-4 w-4 text-violet-600 dark:text-violet-300" strokeWidth={2} />
            </div>
            <div className="min-w-0">
              <h3 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">
                {t('aiInsights')}
              </h3>
              <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                {t('generatedFromTranscript')}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onCopyAll}
              disabled={!insightsMarkdown.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 dark:border-zinc-600 px-3 py-1.5 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50"
            >
              {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Clipboard className="h-3.5 w-3.5" />}
              {copied ? t('copied') : t('copyAll')}
            </button>
            <button
              type="button"
              onClick={onRegenerate}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 dark:border-zinc-600 px-3 py-1.5 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              {t('regenerate')}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
              aria-label="Close"
            >
              <X className="h-4 w-4" strokeWidth={2} />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-5">
          {loading && insightsMarkdown.trim() && (
            <div className="mb-4 flex items-center gap-2 text-sm font-medium text-violet-600 dark:text-violet-300">
              <LumaSpin size="sm" />
              <span className="animate-pulse">{t('analyzingTranscript')}</span>
            </div>
          )}

          {loading && !insightsMarkdown.trim() && (
            <div className="space-y-4">
              <div className="flex items-center gap-2 text-sm font-medium text-violet-600 dark:text-violet-300">
                <LumaSpin size="sm" />
                <span className="animate-pulse">{t('analyzingTranscript')}</span>
              </div>
              <InsightsSkeleton />
            </div>
          )}

          {!loading && error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 dark:border-red-900/50 dark:bg-red-950/40">
              <p className="text-sm font-semibold text-red-700 dark:text-red-300">
                {t('insightsError')}
              </p>
              <p className="mt-1 text-sm text-red-600/90 dark:text-red-400/90">{error}</p>
              <button
                type="button"
                onClick={onRetry}
                className="mt-3 rounded-lg bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700"
              >
                {t('retry')}
              </button>
            </div>
          )}

          {!error && insightsMarkdown.trim() && (
            <div className="text-[15px] font-medium text-zinc-800 dark:text-zinc-100">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                  p: ({ children }) => <p className="mb-4 last:mb-0 leading-[1.75]">{children}</p>,
                  ul: ({ children }) => <ul className="mb-4 last:mb-0 pl-5 space-y-2 list-disc">{children}</ul>,
                  ol: ({ children }) => <ol className="mb-4 last:mb-0 pl-5 space-y-2 list-decimal">{children}</ol>,
                  li: ({ children }) => <li className="leading-[1.75]">{children}</li>,
                  h1: ({ children }) => <h1 className="text-xl font-semibold text-zinc-900 dark:text-zinc-50 mb-3 mt-6 first:mt-0 leading-snug">{children}</h1>,
                  h2: ({ children }) => <h2 className="text-[17px] font-semibold text-zinc-900 dark:text-zinc-50 mb-2.5 mt-5 first:mt-0 leading-snug">{children}</h2>,
                  h3: ({ children }) => <h3 className="text-[15px] font-semibold text-zinc-800 dark:text-zinc-100 mb-2 mt-4 first:mt-0">{children}</h3>,
                  strong: ({ children }) => <strong className="font-semibold text-zinc-900 dark:text-zinc-50">{children}</strong>,
                  em: ({ children }) => <em className="italic text-zinc-600 dark:text-zinc-300">{children}</em>,
                  blockquote: ({ children }) => (
                    <blockquote className="border-l-[3px] border-zinc-200 dark:border-zinc-700 pl-4 my-4 text-zinc-500 dark:text-zinc-400 italic">
                      {children}
                    </blockquote>
                  ),
                  hr: () => <hr className="my-5 border-zinc-100 dark:border-zinc-800" />,
                  a: ({ children, href }) => (
                    <a
                      href={href}
                      className="text-blue-600 dark:text-blue-400 underline underline-offset-2 hover:opacity-80 transition-opacity"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {children}
                    </a>
                  ),
                  code: ({ children }) => (
                    <code className="px-1.5 py-0.5 rounded-md bg-zinc-100 dark:bg-zinc-700/80 text-zinc-700 dark:text-zinc-200 text-[0.83em] font-mono border border-zinc-200 dark:border-zinc-600">
                      {children}
                    </code>
                  ),
                  table: ({ children }) => (
                    <div className="overflow-x-auto my-4 rounded-xl border border-zinc-200 dark:border-zinc-700">
                      <table className="w-full text-[13.5px]">{children}</table>
                    </div>
                  ),
                  thead: ({ children }) => (
                    <thead className="bg-zinc-50 dark:bg-zinc-800/60 border-b border-zinc-200 dark:border-zinc-700">
                      {children}
                    </thead>
                  ),
                  th: ({ children }) => (
                    <th className="px-4 py-2.5 text-left text-[11.5px] font-semibold text-zinc-500 dark:text-zinc-400 uppercase tracking-wide">
                      {children}
                    </th>
                  ),
                  td: ({ children }) => (
                    <td className="px-4 py-2.5 text-zinc-700 dark:text-zinc-300 border-t border-zinc-100 dark:border-zinc-800">
                      {children}
                    </td>
                  ),
                }}
              >
                {insightsMarkdown}
              </ReactMarkdown>
              {loading && (
                <span className="inline-block w-[2px] h-[1.1em] bg-zinc-400 dark:bg-zinc-500 ml-0.5 align-middle animate-pulse rounded-full" />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
