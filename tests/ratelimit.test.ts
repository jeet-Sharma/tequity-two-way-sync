import test from 'node:test'
import assert from 'node:assert/strict'
import { RateLimiter } from '../src/ratelimit.ts'

test('it never lets more than N through in a second', async () => {
  const l = new RateLimiter(10)
  const t0 = Date.now()
  for (let i = 0; i < 15; i++) await l.take()
  assert.ok(Date.now() - t0 >= 400, `took only ${Date.now() - t0}ms`)
  // 15 at 10/sec cannot finish instantly
  l.stop()
})

test('retries and sweep reads come out of the same budget', async () => {
  const l = new RateLimiter(1000)
  for (let i = 0; i < 5; i++) await l.take()   // writes
  for (let i = 0; i < 5; i++) await l.take()   // retries
  for (let i = 0; i < 5; i++) await l.take()   // sweep reads
  assert.equal(l.used(), 15)
  // If retries were free, the brief's 100/sec cap would be broken silently.
  l.stop()
})

test('callers that arrive together are let through in order, not all at once', async () => {
  const l = new RateLimiter(5)
  const order: number[] = []
  await Promise.all(
    [0, 1, 2, 3, 4, 5, 6].map(async (i) => { await l.take(); order.push(i) }),
  )
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6])
  assert.equal(l.used(), 7)
  l.stop()
})

test('a fresh limiter lets the first N through without waiting', async () => {
  const l = new RateLimiter(50)
  const t0 = Date.now()
  for (let i = 0; i < 50; i++) await l.take()
  assert.ok(Date.now() - t0 < 200, `took ${Date.now() - t0}ms`)
  l.stop()
})
