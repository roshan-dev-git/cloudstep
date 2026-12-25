// A small SQL engine: SELECT with joins, subqueries and grouping, plus INSERT, UPDATE, DELETE, CREATE and DROP.
// Athena, Redshift, Aurora, RDS and DynamoDB (PartiQL and condition expressions) all use it.
import { need } from '../model'

export type Tables = Record<string, any[]>
interface Scope { name: string; row: any; cols: Set<string> | null }
interface Env { scopes: Scope[]; group?: Env[]; outer?: Env; /** Columns named with AS, for ORDER BY and HAVING. */ named?: any }
type Expr = ((e: Env) => any) & { text: string; agg?: boolean }
interface Options { /** Reads a table that is not in the list, for example from S3. */ find?: (name: string) => any[]; params?: Record<string, any>; names?: Record<string, string>; /** Missing columns are an error. */ strict?: boolean }
export interface SqlResult { rows: any[]; tables: Tables; note: string; write: boolean; table?: string }

interface Tok { t: 'id' | 'num' | 'str' | 'sym' | 'param' | 'end'; v: string; quoted?: boolean }
const WORDS = new Set('select from where group by having order limit as join inner left right cross on and or not in is null like between union values into insert update delete set create table drop distinct case when then else end asc desc exists remove add'.split(' '))
export function lex(text: string): Tok[] {
  const out: Tok[] = [], re = /\s+|--[^\n]*|('(?:[^']|'')*')|"([^"]*)"|`([^`]*)`|(\d+(?:\.\d+)?)|([:?][A-Za-z_]\w*|\?)|([A-Za-z_#][\w#]*)|(<=|>=|<>|!=|\|\||::|[-+*/%=<>(),.;{}[\]:])/gy
  while (re.lastIndex < text.length) {
    const at = re.lastIndex, m = re.exec(text)
    need(m, `SYNTAX_ERROR near "${text.slice(at, at + 20)}".`)
    if (m![1] !== undefined) out.push({ t: 'str', v: m![1].slice(1, -1).replace(/''/g, "'") })
    else if (m![2] !== undefined || m![3] !== undefined) out.push({ t: 'id', v: m![2] ?? m![3], quoted: true })
    else if (m![4]) out.push({ t: 'num', v: m![4] })
    else if (m![5]) out.push({ t: 'param', v: m![5] })
    else if (m![6]) out.push({ t: 'id', v: m![6] })
    else if (m![7]) out.push({ t: 'sym', v: m![7] })
  }
  return [...out, { t: 'end', v: '' }]
}
const like = (x: any, pattern: any) => new RegExp('^' + String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '[^]*').replace(/_/g, '.') + '$', 'i').test(String(x ?? ''))
const same = (a: any, b: any) => a === b || (a !== undefined && a !== null && b !== undefined && b !== null && (typeof a === 'object' || typeof b === 'object' ? JSON.stringify(a) === JSON.stringify(b) : String(a) === String(b)))
const order = (a: any, b: any) => (same(a, b) ? 0 : a === undefined || a === null ? -1 : b === undefined || b === null ? 1 : typeof a === 'number' && typeof b === 'number' ? a - b : !isNaN(Number(a)) && !isNaN(Number(b)) && a !== '' && b !== '' ? Number(a) - Number(b) : String(a) < String(b) ? -1 : 1)
const AGG = ['count', 'sum', 'avg', 'min', 'max']
const round = (x: number) => Math.round(x * 1e4) / 1e4
const CALLS: Record<string, (...a: any[]) => any> = {
  upper: x => String(x ?? '').toUpperCase(), lower: x => String(x ?? '').toLowerCase(), length: x => String(x ?? '').length, round: (x, k = 0) => Number(Number(x).toFixed(k)), abs: Math.abs, floor: Math.floor, ceil: Math.ceil,
  coalesce: (...a) => a.find(x => x !== undefined && x !== null) ?? null, concat: (...a) => a.map(x => x ?? '').join(''), substr: (x, a, n) => String(x ?? '').substr(a - 1, n), substring: (x, a, n) => String(x ?? '').substr(a - 1, n), trim: x => String(x ?? '').trim(), now: () => new Date().toISOString(), current_date: () => new Date().toISOString().slice(0, 10),
  attribute_exists: x => x !== undefined, attribute_not_exists: x => x === undefined, begins_with: (x, y) => String(x ?? '').startsWith(String(y)), contains: (x, y) => (Array.isArray(x) ? x.some(z => same(z, y)) : String(x ?? '').includes(String(y))), size: x => (x === undefined ? 0 : (x.length ?? Object.keys(x).length)), if_not_exists: (x, y) => x ?? y, list_append: (x, y) => [...(x ?? []), ...(y ?? [])],
}

export class Parser {
  k: Tok[]; i = 0; tables: Tables; o: Options; spare = 0
  constructor(text: string, tables: Tables, o: Options = {}) { this.k = lex(text); this.tables = tables; this.o = o }
  get cur() { return this.k[this.i] }
  is(word: string) { const c = this.cur; return (c.t === 'sym' && c.v === word) || (c.t === 'id' && !c.quoted && c.v.toLowerCase() === word) }
  eat(word: string) { if (!this.is(word)) return false; this.i++; return true }
  want(word: string) { need(this.eat(word), `SYNTAX_ERROR: expected ${word.toUpperCase()} ${this.cur.v ? `near "${this.cur.v}"` : 'at the end'}.`) }
  name(): string { const c = this.cur; need(c.t === 'id' && (c.quoted || !WORDS.has(c.v.toLowerCase())), `SYNTAX_ERROR: a name is expected ${c.v ? `near "${c.v}"` : 'at the end'}.`); this.i++; return this.o.names?.[c.v] ?? c.v }
  end() { this.eat(';'); need(this.cur.t === 'end', `SYNTAX_ERROR near "${this.cur.v}".`) }

  // ---- Expressions ----
  make(from: number, f: (e: Env) => any, ...parts: (Expr | undefined)[]): Expr { return Object.assign(f, { text: this.k.slice(from, this.i).map(x => x.v).join(' ').replace(/ ?([.()]) ?/g, '$1').replace(/ ,/g, ','), agg: parts.some(p => p?.agg) }) }
  expr(): Expr { const at = this.i; let a = this.both(); while (this.eat('or')) { const l = a, r = this.both(); a = this.make(at, e => !!l(e) || !!r(e), l, r) } return a }
  both(): Expr { const at = this.i; let a = this.no(); while (this.eat('and')) { const l = a, r = this.no(); a = this.make(at, e => !!l(e) && !!r(e), l, r) } return a }
  no(): Expr { const at = this.i; if (this.eat('not')) { const x = this.no(); return this.make(at, e => !x(e), x) } return this.compare() }
  compare(): Expr {
    const at = this.i, a = this.sum()
    if (this.eat('is')) { const not = this.eat('not'); if (this.cur.v.toLowerCase() === 'missing') this.i++; else this.want('null'); return this.make(at, e => (a(e) === null || a(e) === undefined || a(e) === '') !== not, a) }
    const not = this.eat('not')
    if (this.eat('like')) { const b = this.sum(); return this.make(at, e => like(a(e), b(e)) !== not, a, b) }
    if (this.eat('between')) { const b = this.sum(); this.want('and'); const c = this.sum(); return this.make(at, e => (order(a(e), b(e)) >= 0 && order(a(e), c(e)) <= 0) !== not, a, b, c) }
    if (this.eat('in')) {
      const close = this.is('[') ? ']' : ')'; if (!this.eat('[')) this.want('(')
      if (this.is('select')) { const q = this.query(); this.want(')'); return this.make(at, e => q(e).some(r => same(Object.values(r)[0], a(e))) !== not, a) }
      const list = this.list(); this.want(close); return this.make(at, e => list.some(x => same(x(e), a(e))) !== not, a)
    }
    need(!not, 'SYNTAX_ERROR near NOT.')
    for (const op of ['<=', '>=', '<>', '!=', '=', '<', '>']) if (this.eat(op)) {
      const b = this.sum()
      return this.make(at, e => { const x = a(e), y = b(e); if (op === '=') return same(x, y); if (op === '<>' || op === '!=') return !same(x, y); if (x === undefined || y === undefined || x === null || y === null) return false; const d = order(x, y); return op === '<' ? d < 0 : op === '>' ? d > 0 : op === '<=' ? d <= 0 : d >= 0 }, a, b)
    }
    return a
  }
  sum(): Expr { const at = this.i; let a = this.product(); for (;;) { const op = ['+', '-', '||'].find(x => this.is(x)); if (!op) return a; this.i++; const l = a, r = this.product(); a = this.make(at, e => (op === '||' ? String(l(e) ?? '') + String(r(e) ?? '') : op === '+' ? Number(l(e)) + Number(r(e)) : Number(l(e)) - Number(r(e))), l, r) } }
  product(): Expr { const at = this.i; let a = this.atom(); for (;;) { const op = ['*', '/', '%'].find(x => this.is(x)); if (!op) return a; this.i++; const l = a, r = this.atom(); a = this.make(at, e => (op === '*' ? Number(l(e)) * Number(r(e)) : op === '/' ? round(Number(l(e)) / Number(r(e))) : Number(l(e)) % Number(r(e))), l, r) } }
  list(): Expr[] { const out: Expr[] = []; if (this.is(')') || this.is(']')) return out; do out.push(this.expr()); while (this.eat(',')); return out }
  atom(): Expr {
    const at = this.i, c = this.cur
    if (this.eat('(')) { if (this.is('select')) { const q = this.query(); this.want(')'); return this.make(at, e => { const r = q(e); need(r.length <= 1, 'The subquery returned more than one row.'); return r[0] ? Object.values(r[0])[0] : null }) } const x = this.expr(); this.want(')'); return this.make(at, x, x) }
    if (this.eat('-')) { const x = this.atom(); return this.make(at, e => -Number(x(e)), x) }
    if (this.eat('{')) { const parts: [string, Expr][] = []; while (!this.is('}')) { const k = this.cur.v; this.i++; this.want(':'); parts.push([k, this.expr()]); if (!this.eat(',')) break } this.want('}'); return this.make(at, e => Object.fromEntries(parts.map(([k, x]) => [k, x(e)]))) }
    if (this.eat('[')) { const l = this.list(); this.want(']'); return this.make(at, e => l.map(x => x(e))) }
    if (c.t === 'num') { this.i++; return this.make(at, () => Number(c.v)) }
    if (c.t === 'str') { this.i++; return this.make(at, () => c.v) }
    if (c.t === 'param') { this.i++; const k = c.v === '?' ? '?' + this.spare++ : c.v; return this.make(at, () => { const p = this.o.params ?? {}; need(k in p, `The value ${k} is not given.`); return p[k] }) }
    if (this.eat('null')) return this.make(at, () => null)
    if (this.is('exists')) { this.i++; this.want('('); const q = this.query(); this.want(')'); return this.make(at, e => q(e).length > 0) }
    if (this.eat('case')) { const arms: [Expr, Expr][] = []; while (this.eat('when')) { const w = this.expr(); this.want('then'); arms.push([w, this.expr()]) } const other = this.eat('else') ? this.expr() : undefined; this.want('end'); return this.make(at, e => { const hit = arms.find(([w]) => w(e)); return hit ? hit[1](e) : other ? other(e) : null }, ...arms.flat(), other) }
    if (c.t === 'id' && !c.quoted && /^(true|false)$/i.test(c.v)) { this.i++; return this.make(at, () => c.v.toLowerCase() === 'true') }
    if (c.t === 'id' && !c.quoted && this.k[this.i + 1].v === '(' && this.k[this.i + 1].t === 'sym') {
      const f = c.v.toLowerCase(); this.i += 2
      if (AGG.includes(f)) {
        const star = this.eat('*'), once = this.eat('distinct'), x = star ? undefined : this.expr(); this.want(')')
        return Object.assign(this.make(at, e => {
          need(e.group, `${f}() cannot be used here.`)
          let v = e.group!.map(g => (x ? x(g) : 1)).filter(y => y !== undefined && y !== null && y !== ''); if (once) v = [...new Set(v)]
          if (f === 'count') return v.length
          if (!v.length) return null
          if (f === 'min' || f === 'max') return [...v].sort(order).at(f === 'min' ? 0 : -1)
          const total = v.reduce((a, b) => a + Number(b), 0); return round(f === 'sum' ? total : total / v.length)
        }), { agg: true })
      }
      need(CALLS[f], `FUNCTION_NOT_FOUND: ${c.v}.`); const args = this.list(); this.want(')')
      return this.make(at, e => CALLS[f](...args.map(a => a(e))), ...args)
    }
    if (/^current_date$/i.test(c.v)) { this.i++; return this.make(at, CALLS.current_date) }
    const path = [this.name()]; while (this.eat('.')) path.push(this.name())
    return this.make(at, e => this.read(path, e))
  }
  read(path: string[], e: Env): any {
    for (let x: Env | undefined = e; x; x = x.outer) {
      if (path.length === 1 && x.named && path[0] in x.named) return x.named[path[0]]
      const own = path.length > 1 && x.scopes.find(s => s.name === path[0]), rest = own ? path.slice(1) : path
      const s = own || x.scopes.find(y => y.row && path[0] in y.row) || x.scopes.find(y => y.cols?.has(path[0]))
      if (s) { need(!this.o.strict || !own || !s.cols || s.cols.has(rest[0]), `COLUMN_NOT_FOUND: ${path.join('.')}`); return rest.reduce((v, k) => v?.[k], s.row) }
    }
    need(!this.o.strict || e.scopes.every(s => !s.cols), `COLUMN_NOT_FOUND: ${path.join('.')}`)
    return undefined
  }

  // ---- Queries ----
  rowsOf(name: string, full = name): any[] {
    if (Object.hasOwn(this.tables, full)) return this.tables[full]
    if (Object.hasOwn(this.tables, name)) return this.tables[name]
    need(this.o.find, `TABLE_NOT_FOUND: ${name}.`); return this.o.find!(full)
  }
  source(): { name: string; rows: (outer?: Env) => any[] } {
    let rows: (o?: Env) => any[], name = ''
    if (this.eat('(')) { rows = this.query(); this.want(')') }
    else { name = this.name(); let full = name; while (this.eat('.')) { name = this.name(); full += '.' + name } const table = name; rows = () => this.rowsOf(table, full) }
    if (this.eat('as') || (this.cur.t === 'id' && !WORDS.has(this.cur.v.toLowerCase()))) name = this.name()
    return { name, rows }
  }
  query(): (outer?: Env) => any[] {
    const first = this.one(), more: [boolean, (o?: Env) => any[]][] = []
    while (this.eat('union')) { const all = this.cur.v.toLowerCase() === 'all'; if (all) this.i++; more.push([all, this.one()]) }
    return outer => more.reduce((a, [all, q]) => { const names = Object.keys(a[0] ?? {}), both = [...a, ...q(outer).map(r => (names.length ? Object.fromEntries(Object.values(r).map((v, n) => [names[n] ?? 'col' + n, v])) : r))]; return all ? both : unique(both) }, first(outer))
  }
  one(): (outer?: Env) => any[] {
    this.want('select')
    const distinct = this.eat('distinct'), cols: { star?: string; x?: Expr; as?: string }[] = []
    do {
      if (this.eat('*')) cols.push({ star: '' })
      else if (this.k[this.i + 1]?.v === '.' && this.k[this.i + 2]?.v === '*') { cols.push({ star: this.name() }); this.i += 2 }
      else { const x = this.expr(); cols.push({ x, as: this.eat('as') || (this.cur.t === 'id' && !WORDS.has(this.cur.v.toLowerCase())) ? this.name() : undefined }) }
    } while (this.eat(','))
    const from: { kind: string; src: ReturnType<Parser['source']>; on?: Expr }[] = []
    if (this.eat('from')) {
      from.push({ kind: 'from', src: this.source() })
      for (;;) {
        if (this.eat(',')) { from.push({ kind: 'cross', src: this.source() }); continue }
        const kind = ['inner', 'left', 'right', 'cross'].find(x => this.eat(x)); if (kind && this.cur.v.toLowerCase() === 'outer') this.i++
        if (!kind && !this.is('join')) break
        this.want('join'); const src = this.source(); from.push({ kind: kind ?? 'inner', src, on: kind === 'cross' ? undefined : (this.want('on'), this.expr()) })
      }
    }
    const where = this.eat('where') ? this.expr() : undefined
    const group: Expr[] = []; if (this.eat('group')) { this.want('by'); do group.push(this.expr()); while (this.eat(',')) }
    const having = this.eat('having') ? this.expr() : undefined
    const sort: [Expr, number, number][] = []; if (this.eat('order')) { this.want('by'); do { const place = this.cur.t === 'num' ? Number(this.cur.v) : 0, x = this.expr(); sort.push([x, this.eat('desc') ? -1 : (this.eat('asc'), 1), place]) } while (this.eat(',')) }
    const limit = this.eat('limit') ? this.expr() : undefined
    need(!where?.agg, 'SYNTAX_ERROR: WHERE cannot contain aggregate functions. Use HAVING.')
    const short = (x: Expr) => (/^[\w.]+$/.test(x.text) ? x.text.split('.').pop()! : x.text)
    const grouped = group.length > 0 || !!having || cols.some(c => c.x?.agg)
    if (grouped) for (const c of cols) need(c.x && (c.x.agg || !/^[\w.]+$/.test(c.x.text) || /^\d/.test(c.x.text) || group.some(g => short(g) === short(c.x!) || g.text === c.as)), `SYNTAX_ERROR: "${c.x?.text ?? '*'}" must be in GROUP BY or inside an aggregate function.`)
    return outer => {
      let envs: Env[] = [{ scopes: [], outer }]
      for (const { kind, src, on } of from) {
        const rows = src.rows(outer), cols = rows.length ? new Set(rows.flatMap(r => Object.keys(r))) : null, used = new Set<any>()
        const before = envs
        envs = envs.flatMap(e => {
          const hits = rows.map(row => ({ ...e, scopes: [...e.scopes, { name: src.name, row, cols }] })).filter((x, n) => { const ok = !on || on(x); if (ok) used.add(rows[n]); return ok })
          return hits.length || kind !== 'left' ? hits : [{ ...e, scopes: [...e.scopes, { name: src.name, row: {}, cols }] }]
        })
        if (kind === 'right') envs.push(...rows.filter(r => !used.has(r)).map(row => ({ outer, scopes: [...(before[0]?.scopes ?? []).map(s => ({ ...s, row: {} })), { name: src.name, row, cols }] })))
        need(envs.length <= 20000, 'Query exhausted resources: the join makes too many rows. Add an ON condition.')
      }
      if (where) envs = envs.filter(e => where(e))
      if (grouped) {
        const parts = new Map<string, Env[]>(); if (!group.length) parts.set('', envs)
        else for (const e of envs) { const named = Object.fromEntries(cols.filter(c => c.as && !c.x!.agg).map(c => [c.as, c.x!(e)])), key = JSON.stringify(group.map(g => g({ ...e, named }) ?? null)); parts.set(key, [...(parts.get(key) ?? []), e]) }
        envs = [...parts.values()].map(g => ({ ...(g[0] ?? { scopes: [], outer }), group: g }))
      }
      let out = envs.map(e => {
        const row: any = {}
        for (const c of cols) if (c.x) row[c.as ?? short(c.x)] = c.x(e) ?? null
        else for (const s of e.scopes) if (!c.star || s.name === c.star) for (const k of s.cols ?? Object.keys(s.row)) row[k in row ? `${s.name}.${k}` : k] = s.row[k] ?? null
        return { row, e: { ...e, named: row } }
      })
      if (having) out = out.filter(x => having(x.e))
      if (sort.length) out = [...out].sort((a, b) => { for (const [x, dir, place] of sort) { const d = order(place ? Object.values(a.row)[place - 1] : x(a.e), place ? Object.values(b.row)[place - 1] : x(b.e)); if (d) return d * dir } return 0 })
      const rows = distinct ? unique(out.map(x => x.row)) : out.map(x => x.row)
      return limit ? rows.slice(0, Number(limit({ scopes: [] }))) : rows
    }
  }
  statement(): SqlResult {
    const t = this.tables, none = { scopes: [] }
    if (this.is('select')) { const q = this.query(); this.end(); const rows = q(); return { rows, tables: t, note: `${rows.length} rows`, write: false } }
    if (this.eat('create')) {
      this.want('table'); const name = this.name()
      if (this.eat('as')) { const q = this.query(); this.end(); return { rows: [], tables: { ...t, [name]: q() }, note: `CREATE TABLE ${name}`, write: true, table: name } }
      need(!Object.hasOwn(t, name), `Table '${name}' already exists.`)
      if (this.eat('(')) { let depth = 1; while (depth && this.cur.t !== 'end') { if (this.is('(')) depth++; if (this.is(')')) depth--; this.i++ } need(!depth, 'SYNTAX_ERROR: a bracket is missing.') }
      this.end(); return { rows: [], tables: { ...t, [name]: [] }, note: `CREATE TABLE ${name}`, write: true, table: name }
    }
    if (this.eat('drop')) { this.want('table'); const name = this.name(); this.end(); this.rowsOf(name); const { [name]: _, ...rest } = t; return { rows: [], tables: rest, note: `DROP TABLE ${name}`, write: true, table: name } }
    if (this.eat('insert')) {
      this.want('into'); const name = this.name(), old = this.rowsOf(name); let add: any[] = []
      if (this.cur.v.toLowerCase() === 'value') { this.i++; const x = this.expr(); add = [x(none)] }
      else {
        let cols: string[] = []; if (this.eat('(')) { do cols.push(this.name()); while (this.eat(',')); this.want(')') }
        if (!cols.length && old[0]) cols = Object.keys(old[0])
        if (this.is('select')) { const q = this.query(); add = q().map(r => (cols.length ? Object.fromEntries(Object.values(r).map((v, n) => [cols[n] ?? 'col' + n, v])) : r)) }
        else { this.want('values'); do { this.want('('); const v = this.list().map(x => x(none)); this.want(')'); need(cols.length === v.length, cols.length ? 'Column count does not match value count.' : 'Name the columns: INSERT INTO table (a, b) VALUES (1, 2).'); add.push(Object.fromEntries(cols.map((c, n) => [c, v[n]]))) } while (this.eat(',')) }
      }
      this.end(); return { rows: [], tables: { ...t, [name]: [...old, ...add] }, note: `INSERT ${add.length}`, write: true, table: name }
    }
    if (this.is('update') || this.is('delete')) {
      const del = this.eat('delete'); if (del) this.want('from'); else this.want('update')
      const name = this.name(), old = this.rowsOf(name), set: [string, Expr][] = [], drop: string[] = []
      while (!del && (this.is('set') || this.is('remove'))) { const rem = this.eat('remove'); if (!rem) this.want('set'); do { const c = this.name(); if (rem) drop.push(c); else { this.want('='); set.push([c, this.sum()]) } } while (this.eat(',')) }
      need(del || set.length || drop.length, 'SYNTAX_ERROR: expected SET.')
      const where = this.eat('where') ? this.expr() : undefined; this.end(); let k = 0
      const cols = old.length ? new Set(old.flatMap(r => Object.keys(r))) : null
      const rows = old.flatMap(row => { const e = { scopes: [{ name, row, cols }] }; if (where && !where(e)) return [row]; k++; if (del) return []; const next = { ...row, ...Object.fromEntries(set.map(([c, x]) => [c, x(e)])) }; for (const d of drop) delete next[d]; return [next] })
      return { rows: [], tables: { ...t, [name]: rows }, note: `${del ? 'DELETE' : 'UPDATE'} ${k}`, write: true, table: name }
    }
    throw new Error('SYNTAX_ERROR: start with SELECT, INSERT, UPDATE, DELETE, CREATE TABLE or DROP TABLE.')
  }
}
const unique = (rows: any[]) => { const seen = new Set<string>(); return rows.filter(r => { const k = JSON.stringify(r); return !seen.has(k) && !!seen.add(k) }) }
export const runSql = (text: string, tables: Tables, o: Options = {}): SqlResult => { need(text.trim(), 'Enter an SQL statement.'); return new Parser(text, tables, { strict: true, ...o }).statement() }
/** Rows for a console table: at most 100, with plain values. */
export const show = (rows: any[]) => rows.slice(0, 100).map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v === null || v === undefined ? 'NULL' : typeof v === 'object' ? JSON.stringify(v) : typeof v === 'boolean' ? String(v) : (v as string | number)])))
/** Tests a DynamoDB condition or filter expression against one item. */
export function condition(text: string, item: any, params: Record<string, any> = {}, names: Record<string, string> = {}): boolean {
  const p = new Parser(text, {}, { params, names }), x = p.expr(); p.end()
  return !!x({ scopes: [{ name: '', row: item ?? {}, cols: null }] })
}
/** Applies a DynamoDB update expression: SET, REMOVE and ADD. */
export function updateItem(text: string, item: any, params: Record<string, any> = {}, names: Record<string, string> = {}): any {
  const p = new Parser(text, {}, { params, names }), next = { ...item }, env = { scopes: [{ name: '', row: item, cols: null }] }
  while (p.cur.t !== 'end') {
    if (p.eat('set')) do { const k = p.name(); p.want('='); next[k] = p.sum()(env) } while (p.eat(','))
    else if (p.eat('remove')) do delete next[p.name()]; while (p.eat(','))
    else if (p.eat('add')) do { const k = p.name(); next[k] = Number(next[k] ?? 0) + Number(p.atom()(env)) } while (p.eat(','))
    else throw new Error(`ValidationException: expected SET, REMOVE or ADD near "${p.cur.v}".`)
  }
  return next
}
