import { describe, expect, it } from 'vitest'
import { condition, runSql, updateItem } from './sql'
const db = { sales: [{ city: 'Chennai', product: 'book', amount: 12 }, { city: 'Mumbai', product: 'pen', amount: 3 }, { city: 'Chennai', product: 'lamp', amount: 40 }], cities: [{ name: 'Chennai', state: 'TN' }, { name: 'Delhi', state: 'DL' }] }
const q = (s: string) => runSql(s, db).rows
describe('SQL engine', () => {
  it('filters, groups, sorts and limits', () => {
    expect(q("SELECT city, sum(amount) AS total, count(*) FROM sales GROUP BY city ORDER BY total DESC")).toEqual([{ city: 'Chennai', total: 52, 'count(*)': 2 }, { city: 'Mumbai', total: 3, 'count(*)': 1 }])
    expect(q("SELECT city FROM sales GROUP BY city HAVING count(*) > 1")).toEqual([{ city: 'Chennai' }])
    expect(q("SELECT product FROM sales WHERE amount BETWEEN 3 AND 12 AND product LIKE 'b%'")).toEqual([{ product: 'book' }])
    expect(q('SELECT DISTINCT city FROM sales ORDER BY 1 DESC LIMIT 1')).toEqual([{ city: 'Mumbai' }])
    expect(q("SELECT upper(product) p, CASE WHEN amount > 10 THEN 'big' ELSE 'small' END size FROM sales WHERE NOT city = 'Mumbai' OR amount = 3")[1]).toEqual({ p: 'PEN', size: 'small' })
  })
  it('joins tables and runs subqueries', () => {
    expect(q('SELECT c.state, sum(s.amount) t FROM sales s JOIN cities c ON s.city = c.name GROUP BY c.state')).toEqual([{ state: 'TN', t: 52 }])
    expect(q('SELECT c.name, s.product FROM cities c LEFT JOIN sales s ON s.city = c.name WHERE s.product IS NULL')).toEqual([{ name: 'Delhi', product: null }])
    expect(q('SELECT product FROM sales WHERE amount > (SELECT avg(amount) FROM sales)')).toEqual([{ product: 'lamp' }])
    expect(q('SELECT name FROM cities c WHERE EXISTS (SELECT * FROM sales s WHERE s.city = c.name)')).toEqual([{ name: 'Chennai' }])
    expect(q('SELECT x.city FROM (SELECT city, amount FROM sales) x WHERE x.city IN (SELECT name FROM cities) AND x.amount > 20')).toEqual([{ city: 'Chennai' }])
    expect(q('SELECT name FROM cities UNION SELECT city FROM sales')).toHaveLength(3)
  })
  it('changes data and explains mistakes', () => {
    let t: any = runSql('CREATE TABLE users (id INT PRIMARY KEY, name VARCHAR(20))', {}).tables
    t = runSql("INSERT INTO users (id, name) VALUES (1, 'Amy'), (2, 'O''Neil')", t).tables
    t = runSql("UPDATE users SET name = 'Ben', id = id + 10 WHERE id = 1", t).tables
    expect(t.users).toEqual([{ id: 11, name: 'Ben' }, { id: 2, name: "O'Neil" }]); expect(runSql('DELETE FROM users WHERE id < 5', t).note).toBe('DELETE 1')
    expect(() => q('SELECT nope FROM sales')).toThrow(/COLUMN_NOT_FOUND/); expect(() => q('SELECT * FROM nope')).toThrow(/TABLE_NOT_FOUND/)
    expect(() => q('SELECT city, sum(amount) FROM sales')).toThrow(/GROUP BY/); expect(() => q('SELEC x')).toThrow(/SYNTAX_ERROR/); expect(() => q('SELECT city FROM sales WHERE sum(amount) > 1')).toThrow(/HAVING/)
  })
  it('reads DynamoDB expressions', () => {
    const item = { id: 'a', n: 5, tags: ['x'] }
    expect(condition('attribute_not_exists(id)', undefined)).toBe(true); expect(condition('attribute_not_exists(id)', item)).toBe(false)
    expect(condition('n > :min AND contains(tags, :t) AND #s = :i', item, { ':min': 3, ':t': 'x', ':i': 'a' }, { '#s': 'id' })).toBe(true)
    expect(updateItem('SET total = n + :x REMOVE tags ADD n :one', item, { ':x': 2, ':one': 1 })).toEqual({ id: 'a', n: 6, total: 7 })
  })
})
