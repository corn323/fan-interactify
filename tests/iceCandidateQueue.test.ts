import { describe, expect, it } from 'vitest'
import { IceCandidateQueue } from '../electron/iceCandidateQueue'

describe('iceCandidateQueue', () => {
  it('keeps candidates that arrive before the remote description, in order', () => {
    const queue = new IceCandidateQueue<string>()
    queue.push('first')
    queue.push('second')
    expect(queue.size).toBe(2)
    expect(queue.drain()).toEqual(['first', 'second'])
    expect(queue.size).toBe(0)
  })

  it('appends candidates that arrive after a drain', () => {
    const queue = new IceCandidateQueue<string>()
    queue.push('a')
    expect(queue.drain()).toEqual(['a'])
    queue.push('b')
    expect(queue.drain()).toEqual(['b'])
  })

  it('drops stale candidates when the peer is closed or replaced', () => {
    const queue = new IceCandidateQueue<string>()
    queue.push('stale')
    queue.clear()
    expect(queue.size).toBe(0)
    expect(queue.drain()).toEqual([])
  })

  it('returns a snapshot so later pushes do not mutate a drained batch', () => {
    const queue = new IceCandidateQueue<string>()
    queue.push('kept')
    const drained = queue.drain()
    queue.push('later')
    expect(drained).toEqual(['kept'])
  })
})
