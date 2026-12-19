import { useEffect, useRef, useState } from 'react'
import { streamChat } from './lib/api'
import type { ChatResponse } from './types/api'

const examples = [
  [
    'How many orders are in each status?',
    'SELECT status, count(*) FROM easyquery_demo.orders GROUP BY status ORDER BY count(*) DESC',
  ],
  [
    'What is the total completed revenue?',
    "SELECT sum(total_amount) FROM easyquery_demo.orders WHERE status = 'completed'",
  ],
  [
    'List completed orders by ID',
    "SELECT id, total_amount FROM easyquery_demo.orders WHERE status = 'completed' ORDER BY id LIMIT 100",
  ],
] as const
const statuses = { Completed: 13982, Pending: 2330, Cancelled: 947, Refunded: 741 }
const base = '/api/v1'
const button = 'border border-current px-4 py-2 hover:underline disabled:opacity-50'

export function Demo() {
  const [index, select] = useState(0)
  const [ws, workspace] = useState('')
  const [live, enable] = useState(false)
  const [q, question] = useState('')
  const [answer, result] = useState<ChatResponse>()
  const [busy, running] = useState(false)
  const [status, message] = useState('')
  const abort = useRef<AbortController>()
  useEffect(() => {
    const controller = new AbortController()
    const options = { signal: controller.signal }
    void fetch(base + '/health', options)
      .then((r) => r.json())
      .then(async (data) => {
        if (data.mode !== 'restricted') return
        enable(true)
        const me = await fetch(base + '/auth/me', options)
        if (me.ok) workspace((await me.json()).workspace)
      })
      .catch(() => {})
    return () => {
      controller.abort()
      abort.current?.abort()
    }
  }, [])
  async function ask(approval?: string) {
    const control = new AbortController()
    abort.current = control
    result(undefined)
    running(true)
    message('Checking question…')
    try {
      await streamChat(
        ws,
        { question: q, approval },
        {
          signal: control.signal,
          onEvent(event, data) {
            if (event === 'result') {
              result(data as ChatResponse)
              message('')
            }
            if (event === 'error') message('Demo unavailable. Explore the examples below.')
            if (event === 'checking_cost') message('Checking query cost…')
          },
        },
      )
    } catch {
      message('Demo unavailable. Explore the examples below.')
    } finally {
      if (control.signal.aborted) message('Cancelled')
      running(false)
    }
  }
  return (
    <main className="min-h-screen bg-[#faf8f2] text-[#25251f]">
      <div className="mx-auto max-w-5xl px-5 py-10 sm:px-10">
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-stone-400 pb-6">
          <strong className="text-2xl">EasyQuery</strong>
          <span className="font-mono text-xs uppercase tracking-widest">
            Synthetic orders / Read only
          </span>
          {live &&
            (ws ? (
              <button
                className={button}
                onClick={async () => {
                  if ((await fetch(base + '/auth/logout', { method: 'POST' })).ok)
                    location.replace('/')
                }}
              >
                Sign out
              </button>
            ) : (
              <a className={button} href={base + '/auth/oauth/github/start'}>
                GitHub · invited testers
              </a>
            ))}
        </header>
        <h1 className="mt-12 text-4xl font-semibold tracking-tight sm:text-5xl">
          Explore 18,000 sample orders
        </h1>
        <p className="my-5 max-w-2xl text-lg">
          These examples use fictional purchases in Indian rupees. You can inspect the SQL for each
          answer. External database connections are disabled.
        </p>
        {ws && (
          <section className="mb-8 border-y border-stone-400 py-5">
            <p>
              Ask about status counts, completed revenue or completed orders. Workers AI classifies
              your question. Questions are saved in demo history. Use fictional data only.
            </p>
            <form
              className="my-4 flex flex-wrap gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                void ask()
              }}
            >
              <input
                required
                maxLength={240}
                disabled={busy}
                className="min-w-0 flex-1 border border-stone-400 bg-white p-3"
                aria-label="Question"
                value={q}
                onChange={(e) => {
                  question(e.target.value)
                  result(undefined)
                }}
              />
              <button className={button} disabled={busy}>
                Ask
              </button>
              {busy && (
                <button type="button" className={button} onClick={() => abort.current?.abort()}>
                  Cancel
                </button>
              )}
            </form>
            <p role="status">{status}</p>
            {answer && (
              <>
                <strong>{answer.answer}</strong>
                {answer.awaiting_confirmation && (
                  <div>
                    <p>{answer.warnings.join(' ')}</p>
                    <code>{answer.generated_sql}</code>
                    <button className={button} onClick={() => void ask(answer.query_id)}>
                      Approve this query once
                    </button>
                  </div>
                )}
                {answer.result && (
                  <div className="max-h-72 overflow-auto">
                    {answer.result.truncated && <p>Showing the first 100 rows.</p>}
                    <table>
                      <thead>
                        <tr>
                          {answer.result.columns.map((c) => (
                            <th className="pr-6" key={c}>
                              {c}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {answer.result.rows.map((row, i) => (
                          <tr key={i}>
                            {answer.result?.columns.map((c) => (
                              <td className="pr-6" key={c}>
                                {String(row[c])}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </section>
        )}
        <h2 className="mb-3 mt-10 font-mono text-xs uppercase tracking-widest">
          Example gallery · precomputed
        </h2>
        <div className="grid border border-stone-300 bg-white md:grid-cols-5">
          <div className="md:col-span-2">
            {examples.map(([title], i) => (
              <button
                key={title}
                aria-pressed={index === i}
                onClick={() => select(i)}
                className={
                  'block w-full border-b border-stone-300 p-5 text-left ' +
                  (index === i ? 'bg-[#813718] text-white' : 'hover:bg-stone-100')
                }
              >
                {title}
              </button>
            ))}
          </div>
          <section
            className="min-w-0 border-stone-300 p-6 md:col-span-3 md:border-l"
            aria-live="polite"
          >
            {index === 0 ? (
              Object.entries(statuses).map(([s, n]) => (
                <div key={s} className="mb-4">
                  <div className="flex justify-between">
                    <span>{s}</span>
                    <strong>{n.toLocaleString('en-IN')}</strong>
                  </div>
                  <div className="mt-1 h-2 bg-stone-100">
                    <div className="h-full bg-[#a84923]" style={{ width: n / 180 + '%' }} />
                  </div>
                </div>
              ))
            ) : index === 1 ? (
              <>
                <p>Gross value of 13,982 completed orders</p>
                <strong className="text-3xl">₹11,15,33,485</strong>
              </>
            ) : (
              <>
                <p>First five completed orders</p>
                {[1, 2, 3, 4, 5].map((id) => (
                  <p className="flex justify-between border-b py-2" key={id}>
                    Order #{id}
                    <span>₹{500 + id * 53}</span>
                  </p>
                ))}
              </>
            )}
            <details className="mt-6">
              <summary className="cursor-pointer">View SQL</summary>
              <pre className="mt-3 whitespace-pre-wrap break-words text-sm">
                {examples[index]?.[1]}
              </pre>
            </details>
          </section>
        </div>
      </div>
    </main>
  )
}
