// Persistent per-document writing requirements state machine.
// Plain JSON serializable (stateVersion: 1), suitable for Cordis sessionProjections
// or standalone Node testing.

import { parseLengthInstruction, normalizeSectionName } from './word-count.mjs';

export const STATE_VERSION = 1;

export function createInitialState() {
  return {
    stateVersion: STATE_VERSION,
    activeDocId: null,
    docs: {}
  };
}

export function createDocumentRecord({ docId, title = '', turn = 1, documentType = null } = {}) {
  if (!docId || typeof docId !== 'string') {
    throw new TypeError('docId must be a non-empty string');
  }
  return {
    docId,
    title,
    version: 1,
    parentVersion: null,
    activeScope: null, // single-turn scope, cleared on next turn
    fields: {
      documentType: documentType || null,
      subject: null,
      audience: null,
      purpose: null,
      timeScope: null,
      structure: null,
      style: null,
      lengthTarget: null,       // persistent full/section upper/approx/exact bound
      pendingRelativeOp: null,  // single-shot relative reduce anchored to baselineVersion
      protectedItems: [],       // persistent locked sections/facts/quotes
      requiredFacts: [],        // must-keep numbers/conditions
      auditMode: 'normal',      // 'normal' | 'strict'
      outputDocx: false,
      strictExportGate: false   // true if user explicitly requires pass before Word export
    },
    provenance: {},             // field -> { sourceTurn, rawText }
    conflicts: [],
    lastCount: null,            // { version, actual, status, diff }
    lastAudit: null,            // { version, mode, status, issues }
    createdAtTurn: turn,
    updatedAtTurn: turn
  };
}

export function ensureDocument(state, { docId, title = '', turn = 1, documentType = null }) {
  const nextDocs = { ...state.docs };
  const existing = nextDocs[docId];
  const doc = existing
    ? { ...existing, title: title || existing.title }
    : createDocumentRecord({ docId, title, turn, documentType });
  nextDocs[docId] = doc;
  return {
    ...state,
    activeDocId: docId,
    docs: nextDocs
  };
}

export function switchActiveDocument(state, docId) {
  if (!state.docs[docId]) {
    throw new Error(`Document not found: ${docId}`);
  }
  return {
    ...state,
    activeDocId: docId
  };
}

export function cloneState(state) {
  return JSON.parse(JSON.stringify(state));
}

function addUnique(list, value) {
  const s = String(value ?? '').trim();
  if (!s) return list;
  return list.includes(s) ? list : [...list, s];
}

function removeItem(list, value) {
  const s = String(value ?? '').trim();
  return list.filter(item => item !== s);
}

/**
 * Strip quoted material / fenced blocks so embedded commands inside reference files
 * cannot mutate the active writing requirements.
 */
function stripReferenceQuotes(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/“[^”]*”/g, ' ')
    .replace(/"[^"]*"/g, ' ');
}

/**
 * Apply a single user turn instruction to the specified (or active) document.
 * - Preserves all confirmed fields unless explicitly changed or revoked.
 * - Clears temporary single-turn activeScope from the previous turn before applying this turn.
 * - Anchors relative reductions (e.g. 再减100字) to requestId + baselineVersion so retries never double-subtract.
 */
export function applyInstruction(state, {
  docId = state.activeDocId,
  turn,
  requestId = `turn-${turn}`,
  rawText,
  baselineCount = null,
  documentType = null,
  auditMode = null,
  outputDocx = null,
  newBodyVersion = false,
  isExportOnly = false
}) {
  if (!docId || !state.docs[docId]) {
    throw new Error(`Active document not found: ${docId}`);
  }
  const prevDoc = state.docs[docId];
  const cleaned = stripReferenceQuotes(rawText);
  const fields = { ...prevDoc.fields };
  const provenance = { ...prevDoc.provenance };
  const conflicts = [...prevDoc.conflicts];

  // Clear previous single-turn temporary scope.
  let activeScope = null;

  // Record explicit metadata args if provided.
  if (documentType) {
    fields.documentType = documentType;
    provenance.documentType = { sourceTurn: turn, rawText };
  }
  if (auditMode === 'normal' || auditMode === 'strict') {
    fields.auditMode = auditMode;
    provenance.auditMode = { sourceTurn: turn, rawText };
  }
  if (typeof outputDocx === 'boolean') {
    fields.outputDocx = outputDocx;
    provenance.outputDocx = { sourceTurn: turn, rawText };
  }

  // Parse subject (以...名义)
  const subjectMatch = cleaned.match(/以([^，。；\n]{2,20}?)的名义/);
  if (subjectMatch) {
    fields.subject = subjectMatch[1].trim();
    provenance.subject = { sourceTurn: turn, rawText };
  }

  // Parse revocation of a field or protected item (取消... / 不再要求...)
  const revokeProtectedMatch = cleaned.match(/(?:取消|解除|不再保护|不再锁定)\s*(第[一二三四五六七八九十\d]+部分)/);
  if (revokeProtectedMatch) {
    const sec = normalizeSectionName(revokeProtectedMatch[1]);
    fields.protectedItems = removeItem(fields.protectedItems, sec);
    provenance.protectedItems = { sourceTurn: turn, rawText };
  }
  if (/(?:取消|不再要求)(?:字数|篇幅)(?:限制|上限|要求)?/.test(cleaned)) {
    fields.lengthTarget = null;
    fields.pendingRelativeOp = null;
    provenance.lengthTarget = { sourceTurn: turn, rawText };
  }

  // Parse persistent section protection (第三部分今后不再动 / 第三部分锁定不动 / 保留第三部分原文)
  const protectMatch = cleaned.match(/(第[一二三四五六七八九十\d]+部分)\s*(?:今后不再动|以后不再动|不再动|锁定|禁止修改|不得修改|保持不变)/);
  if (protectMatch) {
    const sec = normalizeSectionName(protectMatch[1]);
    fields.protectedItems = addUnique(fields.protectedItems, sec);
    provenance.protectedItems = { sourceTurn: turn, rawText };
  }

  // Parse strict export gate
  if (/(?:终审通过|达标|审核通过)(?:后)?(?:才能|才可|再)(?:导出|出\s*Word)/i.test(cleaned)) {
    fields.strictExportGate = true;
    provenance.strictExportGate = { sourceTurn: turn, rawText };
  }

  // Parse style updates
  const styleMatch = cleaned.match(/(?:文风|语言风格|风格)(?:改为|改成|要求|设为)[：:\s]*([^，。；\n]{2,30})/);
  if (styleMatch) {
    fields.style = styleMatch[1].trim();
    provenance.style = { sourceTurn: turn, rawText };
  }

  // Pure export-only turns must NOT re-trigger relative reductions.
  if (!isExportOnly) {
    const parsed = parseLengthInstruction(cleaned, baselineCount);
    if (parsed.scope) {
      activeScope = parsed.scope;
    }
    if (parsed.target) {
      if (parsed.target.kind === 'relative_reduce') {
        const sameOp = prevDoc.fields.pendingRelativeOp
          && prevDoc.fields.pendingRelativeOp.requestId === requestId;
        if (!sameOp) {
          fields.pendingRelativeOp = {
            requestId,
            delta: parsed.target.delta,
            baselineVersion: prevDoc.version,
            baselineCount: parsed.target.baselineCount,
            targetValue: parsed.target.value,
            scope: parsed.target.scope,
            sourceTurn: turn
          };
          provenance.pendingRelativeOp = { sourceTurn: turn, rawText };
        }
      } else {
        // Persistent full or section bound replaces previous bound for the same scope.
        fields.lengthTarget = parsed.target;
        provenance.lengthTarget = { sourceTurn: turn, rawText };
      }
    }
  } else {
    // Export-only clears any completed single-shot relative op so it won't fire again.
    fields.pendingRelativeOp = null;
  }

  const nextVersion = newBodyVersion ? prevDoc.version + 1 : prevDoc.version;
  const nextDoc = {
    ...prevDoc,
    version: nextVersion,
    parentVersion: newBodyVersion ? prevDoc.version : prevDoc.parentVersion,
    activeScope,
    fields,
    provenance,
    conflicts,
    // Invalidate old count and audit when body version advances.
    lastCount: newBodyVersion ? null : prevDoc.lastCount,
    lastAudit: newBodyVersion ? null : prevDoc.lastAudit,
    updatedAtTurn: turn
  };

  return {
    ...state,
    docs: {
      ...state.docs,
      [docId]: nextDoc
    }
  };
}

/**
 * Mark a body revision created without changing requirements.
 * Automatically invalidates stale word-count and audit results.
 */
export function advanceBodyVersion(state, docId = state.activeDocId) {
  const prevDoc = state.docs[docId];
  if (!prevDoc) throw new Error(`Document not found: ${docId}`);
  return {
    ...state,
    docs: {
      ...state.docs,
      [docId]: {
        ...prevDoc,
        parentVersion: prevDoc.version,
        version: prevDoc.version + 1,
        lastCount: null,
        lastAudit: null
      }
    }
  };
}

/**
 * Clear a pending single-shot relative reduction after it has been executed.
 */
export function clearPendingRelativeOp(state, docId = state.activeDocId) {
  const prevDoc = state.docs[docId];
  if (!prevDoc) throw new Error(`Document not found: ${docId}`);
  return {
    ...state,
    docs: {
      ...state.docs,
      [docId]: {
        ...prevDoc,
        fields: {
          ...prevDoc.fields,
          pendingRelativeOp: null
        }
      }
    }
  };
}

/**
 * Build a concise requirement summary for follow-up turns without resending
 * the entire multi-thousand-character rulebook.
 */
export function formatRequirementsSummary(doc) {
  if (!doc) return '';
  const f = doc.fields;
  const lines = [`【本篇持续要求｜${doc.title || doc.docId}｜v${doc.version}】`];
  if (f.documentType) lines.push(`文种：${f.documentType}`);
  if (f.subject) lines.push(`行文主体：${f.subject}`);
  if (f.audience) lines.push(`报送对象：${f.audience}`);
  if (f.timeScope) lines.push(`时间口径：${f.timeScope}`);
  if (f.style) lines.push(`文风：${f.style}`);
  if (f.lengthTarget) {
    const label = f.lengthTarget.kind === 'max'
      ? `上限${f.lengthTarget.value}字`
      : f.lengthTarget.kind === 'exact'
        ? `严格${f.lengthTarget.value}字`
        : `约${f.lengthTarget.value}字`;
    lines.push(`篇幅：${f.lengthTarget.scope === 'full' ? '全文' : f.lengthTarget.scope}${label}`);
  }
  if (f.pendingRelativeOp) {
    const op = f.pendingRelativeOp;
    lines.push(`本轮减字：基于v${op.baselineVersion}再减${op.delta}字${op.targetValue !== null ? `（目标${op.targetValue}字）` : ''}`);
  }
  if (doc.activeScope) {
    lines.push(`本轮范围：仅改${doc.activeScope.section}`);
  }
  if (f.protectedItems.length) {
    lines.push(`持续保护：${f.protectedItems.join('、')}`);
  }
  lines.push(`审核模式：${f.auditMode === 'strict' ? '严格审核' : '普通审核'}`);
  lines.push('原则：未变更要求持续有效；控字数先调整内容与详略，仍冲突时优先保证语言通顺并如实说明差额。');
  return lines.join('\n');
}
