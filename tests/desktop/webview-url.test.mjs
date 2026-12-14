// Unit tests for the strict Tauri frontend URL check
// (`node --test webview-url.test.mjs`).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isTauriFrontendUrl } from './webview-url.mjs'

test('accepts the real embedded frontend origin', () => {
  assert.equal(isTauriFrontendUrl('http://tauri.localhost/'), true)
  assert.equal(isTauriFrontendUrl('http://tauri.localhost/index.html'), true)
  assert.equal(isTauriFrontendUrl('https://tauri.localhost/'), true)
})

test('rejects about:blank and empty values', () => {
  assert.equal(isTauriFrontendUrl('about:blank'), false)
  assert.equal(isTauriFrontendUrl(''), false)
  assert.equal(isTauriFrontendUrl(null), false)
  assert.equal(isTauriFrontendUrl(undefined), false)
})

test('rejects look-alike hostnames', () => {
  assert.equal(isTauriFrontendUrl('http://tauri.localhost.evil.example/'), false)
  assert.equal(isTauriFrontendUrl('http://evil-tauri.localhost/'), false)
  assert.equal(isTauriFrontendUrl('http://tauri.localhost@evil.example/'), false)
  assert.equal(isTauriFrontendUrl('http://sub.tauri.localhost/'), false)
})

test('rejects non-http schemes and other hosts', () => {
  assert.equal(isTauriFrontendUrl('file:///tauri.localhost/index.html'), false)
  assert.equal(isTauriFrontendUrl('http://127.0.0.1:1420/'), false)
  assert.equal(isTauriFrontendUrl('not a url'), false)
})
