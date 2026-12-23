import { execFile } from 'node:child_process';
import { toolEnvironment } from '../scripts/trusted-tools.mjs';
import { assertShareable, checkTirionSubscription, tirionAuthStatus } from './repair-agent.js';
import type { Route } from './omega-campaign-plan.js';

export type Usage = { modelSteps: number | null; attempts: number | null; inputTokens: number | null; outputTokens: number | null };
export type Reply = { status: 'ok' | 'rate-limited' | 'service-unavailable' | 'policy-refused' | 'provider-failed';
  usage: Usage; answer?: unknown; allowFallback?: true };
export type Investigator = (prompt: string, timeoutMs: number) => Promise<Reply>;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {};
export function parseInvestigatorReply(stdout: string, stderr: string, failed: boolean): Reply {
  let result: Record<string, unknown> = {};
  try { result = object(JSON.parse(stdout)); } catch { /* A killed or unstarted process may not have a receipt. */ }
  const cost = object(object(result.usage).session);
  const usage = { modelSteps: count(result.model_steps), attempts: count(cost.provider_request_attempts),
    inputTokens: count(cost.input_tokens), outputTokens: count(cost.output_tokens) };
  const outcome = object(result.outcome);
  const error = object(result.error);
  const strings = (...values: unknown[]) => values.filter((value): value is string => typeof value === 'string');
  const codes = strings(outcome.status, outcome.reason, result.exit_classification, outcome.stop_reason, outcome.stopReason,
    outcome.providerStopReason, error.code, error.status, error.type, error.reason);
  const diagnostics = strings(result.error, error.message);
  const policy = /refus|permission.?fail|policy|moderation|safety|content.?filter|prohibited.?content|blocked.?prompt|\bdenied\b/i;
  const refuses = /\b(?:I (?:cannot|can.t|won.t)|unable to comply|refus(?:al|ed))\b/i;
  const text = String(result.final_text ?? '').trim();
  if (object(result.structured_output).action === 'refuse' || policy.test([...codes, ...diagnostics, stderr].join(' '))) {
    return { status: 'policy-refused', usage };
  }
  if (failed || result.schema_version !== 1 || outcome.status !== 'completed') {
    if (policy.test(text) || refuses.test(text)) return { status: 'policy-refused', usage };
    if (result.schema_version === 1 && result.exit_classification === 'structured_output_invalid') return { status: 'ok', usage };
    // Only positive evidence from the machine receipt authorizes a route change. A killed process,
    // missing receipt, local budget, permission failure or arbitrary stderr never does.
    const rate = /^(?:rate[-_]limited|resource[-_]exhausted|quota[-_]exhausted|insufficient[-_]quota|usage[-_]limit[-_]reached)$/i;
    const unavailable = /^(?:service[-_]unavailable|server[-_]overloaded)$/i;
    const nonTransient = /auth|credential|payment|billing|model.not.found|served.mismatch|budget|invalid|cancel|\b(?:400|401|402|403|404)\b/i;
    const http = (value: string, status: string) => new RegExp(`\\b(?:HTTP(?: status)?|status(?: code)?)[: ]+${status}\\b`, 'i').test(value);
    const limited = codes.some(value => rate.test(value)) || diagnostics.some(value => rate.test(value) || http(value, '429') ||
      /\b(?:RESOURCE_EXHAUSTED|TOO_MANY_REQUESTS):\s*\[429\]|\byou(?:'ve| have) (?:hit|reached) your (?:ChatGPT )?usage limit\b/i.test(value));
    // Tirion's documented pre-connection exit has no delivered answer or model step.
    const lostBeforeReply = result.exit_classification === 'connection_lost' && result.exit_code === 75 && usage.modelSteps === 0 && !text;
    const down = lostBeforeReply || codes.some(value => unavailable.test(value)) || diagnostics.some(value => unavailable.test(value) || http(value, '(?:502|503|504)') ||
      /\bUNAVAILABLE:\s*\[503\]/i.test(value));
    if ((limited || down) && !nonTransient.test([...codes, ...diagnostics, stderr].join(' '))) {
      return { status: limited ? 'rate-limited' : 'service-unavailable', usage,
        ...(result.schema_version === 1 && ['failed', 'incomplete'].includes(String(outcome.status)) &&
          !(limited && down) ? { allowFallback: true as const } : {}) };
    }
    return { status: 'provider-failed', usage };
  }
  let answer: unknown = result.structured_output;
  if (answer === undefined || answer === null) {
    const fenced = /^```(?:json)?\s*\r?\n([\s\S]+?)\r?\n```$/i.exec(text);
    try { answer = JSON.parse(fenced?.[1] ?? text); } catch {
      if (refuses.test(text)) return { status: 'policy-refused', usage };
    }
  }
  if (object(answer).action === 'refuse') return { status: 'policy-refused', usage };
  return { status: 'ok', usage, answer };
}

export async function tirionInvestigator(cwd: string, timeoutMs: number, route: Route = { profile: 'chatgpt' }): Promise<Investigator> {
  const profile = route.profile;
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/SONAR|TOKEN|API_KEY|TIRION_GOOGLE_KEY|TIRION_CREDENTIAL_/i.test(key)));
  const tool = await (async () => {
    if (profile === 'chatgpt') return checkTirionSubscription(cwd, profile, timeoutMs);
    const { tool, status } = await tirionAuthStatus(cwd, profile, timeoutMs);
    const rows = object(object(status).data).statuses;
    // Tirion reports a built-in service credential with a null profile and the service section.
    const row = Array.isArray(rows) && rows.map(object).find(item => item.provider === 'google' && item.status === 'ok' &&
      (item.profile === 'google' || item.profile === null && item.section === 'google'));
    if (!row) throw new Error('No usable Google Gemini credential in this execution environment');
    const binding = row.env_var;
    if (row.env_set === true && typeof binding === 'string' && ['TIRION_GOOGLE_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY'].includes(binding)) {
      inherited[binding] = process.env[binding];
    }
    return tool;
  })();
  const env = toolEnvironment(tool, inherited);
  return (prompt, timeoutMs) => {
    assertShareable(prompt);
    const args = ['--mode', 'build', '--build-provider-profile', profile,
      ...(route.profile === 'google' ? ['--build-base-model', route.model, '--reasoning-effort', 'low'] : []), '--prompt', '-', '--format', 'result-json',
      '--quiet', '--ephemeral', '--deny-tool', '*', '--no-subagents', '--no-memory-auto-save', '--prompt-permission-mode', 'fail-on-ask',
      '--max-model-requests', '1',
      '--max-output-tokens', route.profile === 'google' ? '1800' : '900', '--timeout', String(Math.max(1, Math.floor((timeoutMs - 1_000) / 1_000)))];
    return new Promise(resolve => {
      const child = execFile(tool.file, args, { cwd, env, shell: false, windowsHide: true, timeout: timeoutMs, maxBuffer: 256 * 1024 },
        (error, stdout, stderr) => resolve(parseInvestigatorReply(stdout, stderr, Boolean(error))));
      child.stdin?.on('error', () => {});
      child.stdin?.end(prompt);
    });
  };
}
