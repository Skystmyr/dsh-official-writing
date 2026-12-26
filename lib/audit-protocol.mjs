// Audit protocol, version-bound acceptance, delivery feedback formatting,
// and Word readback body consistency checks for @local/official-writing.

import { countVisibleChars, evaluateLength } from './word-count.mjs';

export const AUDIT_MODES = Object.freeze({
  NORMAL: 'normal',
  STRICT: 'strict'
});

/**
 * Accept an audit result only if it matches the exact current document version.
 * Stale results arriving after the body has been edited are rejected.
 */
export function acceptAuditResult(doc, auditResult) {
  if (!doc || !auditResult) {
    return { accepted: false, reason: 'missing_input', doc };
  }
  if (auditResult.version !== doc.version) {
    return { accepted: false, reason: 'stale_version', doc };
  }
  if (auditResult.status === 'cancelled') {
    return {
      accepted: false,
      reason: 'cancelled',
      doc: {
        ...doc,
        lastAudit: {
          version: doc.version,
          mode: auditResult.mode || doc.fields.auditMode,
          status: 'cancelled',
          issues: []
        }
      }
    };
  }
  const normalizedStatus = (auditResult.status === 'timeout' || auditResult.status === 'unavailable')
    ? 'independent_incomplete'
    : auditResult.status;

  return {
    accepted: true,
    reason: null,
    doc: {
      ...doc,
      lastAudit: {
        version: doc.version,
        mode: auditResult.mode || doc.fields.auditMode,
        status: normalizedStatus,
        issues: Array.isArray(auditResult.issues) ? auditResult.issues : []
      }
    }
  };
}

/**
 * Determine whether Word export is allowed under the current audit & length state.
 * Notes are ALWAYS kept outside the formal document body.
 */
export function evaluateDeliveryStatus(doc, bodyText) {
  const actual = countVisibleChars(bodyText);
  const target = doc?.fields?.lengthTarget || null;
  const lengthEval = evaluateLength(actual, target);
  const audit = doc?.lastAudit && doc.lastAudit.version === doc.version ? doc.lastAudit : null;

  const warnings = [];
  let canExportWord = true;
  let deliveryState = 'ready';

  if (lengthEval.status === 'over') {
    warnings.push(`正文${actual}字，超过上限${target.value}字（超出${lengthEval.diff}字）。已优先保留完整通顺表述。`);
    if (doc?.fields?.strictExportGate) {
      canExportWord = false;
      deliveryState = 'blocked_over_limit';
    }
  } else if (lengthEval.status === 'under' && target?.kind === 'exact') {
    warnings.push(`正文${actual}字，较严格目标${target.value}字少${Math.abs(lengthEval.diff)}字。`);
  }

  if (doc?.fields?.auditMode === AUDIT_MODES.STRICT) {
    if (!audit || audit.status === 'independent_incomplete' || audit.status === 'cancelled') {
      warnings.push('已完成普通自检，独立终审未完成。');
      if (doc?.fields?.strictExportGate) {
        canExportWord = false;
        deliveryState = 'blocked_audit_incomplete';
      }
    }
  }

  const summary = warnings.length
    ? warnings.join('\n')
    : (target
      ? `正文${actual}字，符合${target.kind === 'max' ? `${target.value}字以内` : `目标${target.value}字`}的要求。`
      : `正文${actual}字。`);

  return {
    version: doc?.version ?? 1,
    actualCount: actual,
    length: lengthEval,
    auditStatus: audit?.status || 'none',
    canExportWord,
    deliveryState,
    summary,
    warnings
  };
}

const NEGATION_TOKENS = ['尚未', '不得', '不能', '不可', '不会', '没有', '未', '不', '无', '非', '没'];

function extractNumbers(text) {
  return (String(text ?? '').match(/\d+(?:\.\d+)?%?/g) || []).sort();
}

function countToken(text, token) {
  const s = String(text ?? '');
  let count = 0;
  let idx = 0;
  while ((idx = s.indexOf(token, idx)) !== -1) {
    count += 1;
    idx += token.length;
  }
  return count;
}

/**
 * Compare expected finalized body text with text read back from exported Word (.docx).
 * Flags missing paragraphs, changed numbers, and dropped/added negation words.
 */
export function verifyBodyConsistency(expectedText, actualText) {
  const expParas = String(expectedText ?? '')
    .replace(/\r\n/g, '\n')
    .split(/\n+/)
    .map(p => p.trim())
    .filter(Boolean);
  const actParas = String(actualText ?? '')
    .replace(/\r\n/g, '\n')
    .split(/\n+/)
    .map(p => p.trim())
    .filter(Boolean);

  const issues = [];

  if (expParas.length !== actParas.length) {
    issues.push({
      kind: 'paragraph_count_mismatch',
      expected: expParas.length,
      actual: actParas.length
    });
  }

  const expNums = extractNumbers(expectedText);
  const actNums = extractNumbers(actualText);
  if (expNums.join(',') !== actNums.join(',')) {
    issues.push({
      kind: 'number_mismatch',
      expected: expNums,
      actual: actNums
    });
  }

  const expJoined = expParas.join('\n');
  const actJoined = actParas.join('\n');
  for (const tok of NEGATION_TOKENS) {
    const ec = countToken(expJoined, tok);
    const ac = countToken(actJoined, tok);
    if (ec !== ac) {
      issues.push({
        kind: 'negation_mismatch',
        token: tok,
        expected: ec,
        actual: ac
      });
    }
  }

  return {
    consistent: issues.length === 0,
    issues
  };
}
