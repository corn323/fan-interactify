// Unit tests for the artifact secret redaction (`node --test redact.test.mjs`).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { redact } from './redact.mjs'

test('hostToken value is masked and the JSON key is preserved', () => {
  const input = '{"hostToken":"super-secret-host-value","x":1}'
  const out = redact(input)
  assert.equal(out, '{"hostToken":"***","x":1}')
  assert.ok(!out.includes('super-secret-host-value'))
  assert.doesNotThrow(() => JSON.parse(out))
})

test('joinToken value is masked and the JSON key is preserved', () => {
  const input = '{ "joinToken" : "super-secret-join-value" }'
  const out = redact(input)
  assert.equal(out, '{ "joinToken":"***" }')
  assert.ok(!out.includes('super-secret-join-value'))
  assert.doesNotThrow(() => JSON.parse(out))
})

test('URL t / token / credential params are masked', () => {
  const input = 'https://relay.example/j/s1?t=abc123&token=def456&credential=ghi789&keep=1'
  const out = redact(input)
  assert.ok(out.includes('t=***'))
  assert.ok(out.includes('token=***'))
  assert.ok(out.includes('credential=***'))
  assert.ok(out.includes('keep=1'), 'non-secret params stay readable')
  for (const secret of ['abc123', 'def456', 'ghi789']) {
    assert.ok(!out.includes(secret), `secret ${secret} must not survive`)
  }
})

test('env secret values are masked anywhere in the text', () => {
  process.env.FAN_E2E_INTERNAL_SECRET = 'env-secret-value-123'
  try {
    const out = redact('leaked env-secret-value-123 in a log line')
    assert.equal(out, 'leaked *** in a log line')
    assert.ok(!out.includes('env-secret-value-123'))
  } finally {
    delete process.env.FAN_E2E_INTERNAL_SECRET
  }
})

test('already-safe text is unchanged and JSON still parses', () => {
  const input = '{"a":1,"b":"hello"}'
  const out = redact(input)
  assert.equal(out, input)
  assert.deepEqual(JSON.parse(out), { a: 1, b: 'hello' })
})
