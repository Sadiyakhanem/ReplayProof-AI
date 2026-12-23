import { sha } from './local-campaign-quality.js';
import { assertShareable } from './repair-agent.js';

const maxAuditBytes = 24 * 1024;
// Withhold whole replies on a match; redacting individual spans can leave fragments behind.
const sensitive = /\b(?:bearer|basic)\s+[A-Za-z0-9+/=_-]{8,}|\b(?:authorization|credential|password|passwd|secret|token|api[_-]?key|private[_-]?key)\b\s*["']?\s*[:=]|\b(?:https?:\/\/[^\s/'"@]+@|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})|\b[A-Za-z0-9+/_-]{32,}={0,2}/i;

export function rejectedProposalAudit(source: string, knownSecrets: readonly string[]) {
  const metadata = { sha256: sha(source), bytes: Buffer.byteLength(source) };
  if (metadata.bytes > maxAuditBytes) return { ...metadata, retention: 'withheld-size' };
  if (knownSecrets.some(secret => secret && source.includes(secret)) || sensitive.test(source) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(source)) {
    return { ...metadata, retention: 'withheld-sensitive-or-unsafe-text' };
  }
  try { assertShareable(source); }
  catch { return { ...metadata, retention: 'withheld-sensitive-or-unsafe-text' }; }
  return { ...metadata, retention: 'audit-only', text: source };
}
