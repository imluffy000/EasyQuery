import { describe, expect, it } from 'vitest'
import { interpret, faithful } from './intent'
import { plan } from './templates'

const columns = ['id', 'status', 'total_amount'].map((column_name) => ({
  column_name,
  schema_name: 'example',
  table_name: 'orders',
  data_type: column_name === 'status' ? 'text' : 'numeric',
}))
const questions = [
  'Which two order statuses have the highest total revenue? Show status and summed total_amount, highest first.',
  'For orders with total_amount at least 10000, count orders by status, largest count first.',
  'Rank all statuses by average order value, lowest average first.',
  'What is the smallest total_amount among refunded orders?',
  'For orders with total_amount greater than 10000, show the top three statuses by sum of total_amount, highest first.',
  'How many distinct order statuses are there?',
  'How many completed orders have total_amount between 5000 and 10000 inclusive?',
  'What percentage of all orders are refunded?',
  'What is the median total_amount for each order status?',
  'Show monthly revenue growth by customer region using orders and customers.',
  'In easyquery_demo.orders, sum total_amount grouped by status, sort descending by the sum, limit 2.',
  'In easyquery_demo.orders, filter total_amount > 10000, sum total_amount grouped by status, sort descending by the sum, limit 3.',
]
const compile = (q: string) => plan(interpret(q, columns) ?? '{}', columns, 100)
describe('Live analytics regression cases', () => {
  it.each([
    [0, 'sum', 2, 'DESC'],
    [1, 'count', 100, 'DESC'],
    [2, 'avg', 100, 'ASC'],
    [4, 'sum', 3, 'DESC'],
    [8, 'median', 100, 'DESC'],
    [10, 'sum', 2, 'DESC'],
    [11, 'sum', 3, 'DESC'],
  ] as const)('preserves grouped metric and ordering for case index %i', (index, op, cap, sort) => {
    const p = compile(questions[index]!.replace('easyquery_demo.', 'example.'))
    expect(p).toMatchObject({ op, cap, group: 'status' })
    expect(p?.sql).toContain('ORDER BY value ' + sort)
    if (index === 1 || index === 4 || index === 11) {
      expect(p?.args).toEqual(['10000'])
      expect(p?.sql).toContain(index === 1 ? '>= $1' : '> $1')
    }
  })
  it('keeps both range bounds and the status', () => {
    const p = compile(questions[6]!)
    expect(p?.args).toEqual(['completed', '5000', '10000'])
    expect(p?.sql).toContain('"status" = $1 AND "total_amount" >= $2 AND "total_amount" <= $3')
  })
  it('uses a filtered numerator and the full denominator', () => {
    const p = compile(questions[7]!)
    expect(p?.args).toEqual(['refunded'])
    expect(p?.sql).toContain('COUNT(*) FILTER (WHERE "status" = $1) / NULLIF(COUNT(*), 0)')
  })
  it('checks AI plans and rejects missing constraints or substituted metrics', () => {
    for (const i of [3, 5, 6, 7, 8, 9])
      expect(faithful(questions[i]!, { op: 'avg', filters: [] })).toBe(false)
    expect(interpret(questions[9]!, columns)).toBe('{}')
  })
  it('supports different tables, bounds and measures', () => {
    const rows = columns.map((c) => ({
      ...c,
      table_name: 'tickets',
      column_name:
        c.column_name === 'total_amount' ? 'cost' : c.column_name === 'status' ? 'region' : 'id',
    }))
    const sql = (q: string) => plan(interpret(q, rows) ?? '{}', rows, 100)
    expect(sql('Bottom 5 region by sum of cost')?.sql).toContain(
      'ORDER BY value ASC NULLS LAST LIMIT 6',
    )
    expect(sql('Median cost by region')?.sql).toContain('PERCENTILE_CONT(0.5)')
    expect(sql('Count tickets with cost between -2.5 and 7')?.args).toEqual(['-2.5', '7'])
    expect(sql('Median unknown by region')).toBeNull()
    expect(sql('Count tickets with cost between 7 and 2')).toBeNull()
  })
})
