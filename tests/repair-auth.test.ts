import assert from 'node:assert/strict';
import test from 'node:test';
import { checkTirionSubscription, hasTirionSubscription } from '../src/repair-agent.js';

const receipt = (...statuses: unknown[]) => ({ schema: 1, command: 'auth.status', data: { statuses } });
const signedIn = { provider: 'chatgpt', profile: 'chatgpt', oauth: true, oauth_configured: true, status: 'ok' };

test('recognizes ChatGPT OAuth status with either the ChatGPT or Codex provider name', () => {
  assert.equal(hasTirionSubscription(receipt(signedIn)), true);
  assert.equal(hasTirionSubscription(receipt({ ...signedIn, provider: 'openai-codex' })), true);
});

test('rejects the observed subprocess status, API-key authentication and unavailable OAuth', () => {
  const unavailable = { ...signedIn, provider: 'openai-codex', profile: null, oauth_configured: false, status: 'not_configured' };
  assert.equal(hasTirionSubscription(receipt(unavailable)), false);
  assert.equal(hasTirionSubscription(receipt({ ...signedIn, provider: 'openai', oauth: false })), false);
  assert.equal(hasTirionSubscription(receipt({ ...signedIn, oauth: false })), false);
  assert.equal(hasTirionSubscription(receipt({ ...signedIn, oauth_configured: false })), false);
  assert.equal(hasTirionSubscription(receipt({ ...signedIn, status: 'not_configured' })), false);
});

test('rejects missing or malformed status data without throwing', () => {
  for (const value of [null, undefined, 1, {}, receipt(), receipt(null, 1, 'ok', {}), { data: { statuses: signedIn } }]) {
    assert.equal(hasTirionSubscription(value), false);
  }
});

test('preflight rejects invalid profile input before launching Tirion', async () => {
  await assert.rejects(checkTirionSubscription(process.cwd(), 'chatgpt --help'), /Invalid Tirion subscription profile/);
});
