import type { Column } from './templates'

const numbers = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
]
const numeric = new Set(['int2', 'int4', 'int8', 'float4', 'float8', 'numeric'])
const statuses =
  'completed|pending|cancelled|canceled|refunded|open|closed|failed|paid|unpaid|shipped|active|inactive|approved|rejected'
const statusWord = new RegExp('\\b(' + statuses + ')\\b', 'g')
const blocked =
  /\b(join|growth|monthly|weekly|yearly|percentile|ratio|rolling|running total|delete|insert|update|drop|truncate|except|excluding|without|not|or)\b/i
const clarify = '{}'

// Only compile requests whose entire vocabulary is accounted for. Unknown
// wording falls back to AI, except where a partial plan could change the metric.
export function interpret(question: string, columns: Column[]): string | undefined {
  let q = question
    .toLowerCase()
    .trim()
    .replace(/[?.!]+$/, '')
    .replace(/\s+/g, ' ')
  if (blocked.test(q)) return clarify
  const risky = /\b(between|median|percent(?:age)?|share|top|bottom|limit)\b|%/.test(q)
  const fallback = risky ? clarify : undefined
  const tables = [...new Set(columns.map((c) => c.schema_name + '.' + c.table_name))]
  const words = new Set(q.split(/[^a-z0-9_.]+/))
  const matches = tables.filter(
    (t) => words.has(t.toLowerCase()) || words.has(t.split('.')[1]!.toLowerCase()),
  )
  const table = matches.length === 1 ? matches[0] : tables.length === 1 ? tables[0] : undefined
  if (!table) return fallback
  const rows = columns.filter((c) => c.schema_name + '.' + c.table_name === table)
  const name = rows[0]!.table_name.toLowerCase()
  const singular = name.endsWith('s') ? name.slice(0, -1) : name
  const fields = new Map(rows.map((c) => [c.column_name.toLowerCase(), c]))
  if (fields.size !== rows.length) return clarify
  const status = fields.get('status')
  const where: { column: string; test: string; value: string }[] = []
  const clean = (s: string) => s.replace(/[,?]/g, ' ').replace(/\s+/g, ' ').trim()
  q = clean(
    q.replace(/[a-z_][a-z_0-9]*(?:\.[a-z_][a-z_0-9]*)?/g, (w) =>
      w === table.toLowerCase() || w === name || w === singular
        ? ' '
        : w === 'statuses' && status
          ? 'status'
          : w,
    ),
  )
  const states = q.match(statusWord) ?? []
  if (states.length) {
    if (!status || states.length !== 1 || !['text', 'bpchar', 'varchar'].includes(status.data_type))
      return fallback
    where.push({ column: status.column_name, test: 'eq', value: states[0]! })
    q = clean(q.replace(statusWord, ' '))
  }
  const emit = (op: string, column?: Column, group?: Column, sort = 'desc', limit = 100) =>
    JSON.stringify({
      table,
      op,
      column: column?.column_name,
      group: group?.column_name,
      sort,
      limit,
      where: where.length ? where : null,
    })
  if (/^(?:what )?(?:percentage|percent|share) of (?:all )?(?:are|is)$/.test(q) && states.length)
    return emit('percentage')
  const range = q.match(/\b(\w+) between (-?\d+(?:\.\d+)?) and (-?\d+(?:\.\d+)?)(?: inclusive)?\b/)
  if (range) {
    const c = fields.get(range[1]!)
    if (!c || !numeric.has(c.data_type) || Number(range[2]) > Number(range[3])) return clarify
    where.push(
      { column: c.column_name, test: 'gte', value: range[2]! },
      { column: c.column_name, test: 'lte', value: range[3]! },
    )
    q = clean(q.replace(range[0], ' '))
  }
  const comparison = q.match(
    /\b(\w+)\s*(>=|<=|>|<|=|at least|at most|greater than|less than|above|below)\s*(-?\d+(?:\.\d+)?)\b/,
  )
  if (comparison) {
    const c = fields.get(comparison[1]!)
    if (!c || !numeric.has(c.data_type)) return clarify
    const tests: Record<string, string> = {
      '>': 'gt',
      '<': 'lt',
      '>=': 'gte',
      '<=': 'lte',
      '=': 'eq',
      'at least': 'gte',
      'at most': 'lte',
      'greater than': 'gt',
      'less than': 'lt',
      above: 'gt',
      below: 'lt',
    }
    where.push({ column: c.column_name, test: tests[comparison[2]!]!, value: comparison[3]! })
    q = clean(q.replace(comparison[0], ' '))
  }
  // Normalize ranking instructions independently of group and measure order.
  let limit = 100
  const rank = q.match(
    /\b(top|bottom|limit|which|show) (\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/,
  )
  if (rank && (/^\d+$/.test(rank[2]!) || numbers.includes(rank[2]!))) {
    limit = Number(rank[2]) || numbers.indexOf(rank[2]!)
    if (limit < 1 || limit > 100) return clarify
    q = clean(q.replace(rank[0], ' '))
  }
  const asc = /\b(asc|ascending|lowest|smallest|bottom)\b/.test(q) || rank?.[1] === 'bottom'
  if (asc && /\b(desc|descending|highest|largest)\b/.test(q)) return clarify
  const sort = asc ? 'asc' : 'desc'
  q = clean(
    q
      .replace(/\band (summed|average|count|median)\b/g, ' $1')
      .replace(
        /\b(?:sort )?(?:ascending|descending|asc|desc)(?: by (?:the )?(?:sum|count|average|value))?\b/g,
        ' ',
      )
      .replace(
        /\b(?:highest|largest|lowest|smallest) (?:(?:count|average|sum|value) )?first\b/g,
        ' ',
      )
      .replace(/\b(how many|count of|number of)\b/g, 'count')
      .replace(
        /\b(what is|show|the|for|each|all|rank|in|filter|with|have|by|of|grouped|among|are|there)\b/g,
        ' ',
      ),
  )
  if (q === 'count' && !rank) return emit('count')
  const tokens = q.split(' ')
  const measures = new Set<string>()
  const groups = new Set<string>()
  const ops = new Set<string>()
  const aliases: Record<string, string> = {
    sum: 'sum',
    summed: 'sum',
    avg: 'avg',
    average: 'avg',
    median: 'median',
    count: 'count',
  }
  for (const token of tokens) {
    if (Object.hasOwn(aliases, token)) {
      ops.add(aliases[token]!)
      continue
    }
    const c = fields.get(token)
    if (c) {
      if (numeric.has(c.data_type)) measures.add(token)
      else groups.add(token)
    } else if (token === 'revenue' || token === 'value') {
      const amounts = ['total_amount', 'amount', 'order_value', 'price'].filter((k) =>
        fields.has(k),
      )
      if (amounts.length !== 1) return fallback
      measures.add(amounts[0]!)
      if (token === 'revenue') ops.add('sum')
    } else if (token !== 'total' && token !== 'highest' && token !== 'lowest') return fallback
  }
  if (groups.size > 1 || ops.size !== 1 || /\b(?:and|where)\b/.test(q)) return fallback
  if (!groups.size && (rank || /\b(by|grouped|each|highest|lowest)\b/i.test(question)))
    return fallback
  const group = fields.get([...groups][0]!)
  const op = [...ops][0]!
  if (op === 'count' ? measures.size !== 0 : measures.size !== 1) return fallback
  return emit(op, fields.get([...measures][0]!), group, sort, limit)
}

// A syntactically valid plan may still omit a condition or use another measure.
export function faithful(
  question: string,
  p: {
    op: string
    filters: { value: unknown; test: string; column: string }[]
    column?: string
    group?: string
  },
) {
  const q = question.toLowerCase()
  if (blocked.test(q)) return false
  if (/\bmedian\b/.test(q) && p.op !== 'median') return false
  if (/\bdistinct\b/.test(q) && p.op !== 'distinct') return false
  if (/\b(smallest|minimum)\b/.test(q) && !/\bfirst\b/.test(q) && p.op !== 'min') return false
  if (/\b(percentage|percent|share)\b|%/.test(q) && p.op !== 'percentage') return false
  if (/\bbetween\b/.test(q)) {
    const bounds = q.match(/\b(\w+) between (-?\d+(?:\.\d+)?) and (-?\d+(?:\.\d+)?)\b/)
    if (
      !bounds ||
      !['gte', 'lte'].every((t, i) =>
        p.filters.some(
          (w) =>
            w.test === t &&
            w.column.toLowerCase() === bounds[1] &&
            String(w.value) === bounds[i + 2],
        ),
      )
    )
      return false
  }
  if (/\b(avg|average)\b/.test(q) && p.op !== 'avg') return false
  if (/\b(sum|summed)\b/.test(q) && p.op !== 'sum') return false
  if (/\b(how many|count)\b/.test(q) && !['count', 'distinct'].includes(p.op)) return false
  for (const value of q.match(statusWord) ?? []) {
    if (
      !p.filters.some(
        (w) => w.test === 'eq' && w.column.toLowerCase() === 'status' && w.value === value,
      )
    )
      return false
  }
  return true
}
