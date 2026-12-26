import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

import { apply, RULES_VERSION, loadWritingRules } from './index.js';
import { compareRules } from './scripts/sync-rules.mjs';
import { countVisibleChars, parseLengthInstruction, evaluateLength } from './lib/word-count.mjs';
import {
  createInitialState,
  ensureDocument,
  switchActiveDocument,
  applyInstruction,
  advanceBodyVersion,
  clearPendingRelativeOp,
  cloneState,
  formatRequirementsSummary
} from './lib/requirements-state.mjs';
import {
  AUDIT_MODES,
  acceptAuditResult,
  evaluateDeliveryStatus,
  verifyBodyConsistency
} from './lib/audit-protocol.mjs';

const canonicalRules = loadWritingRules();
const localSkillPath = join(homedir(), '.dsh', 'skills', 'official-document-writing', 'SKILL.md');
const localSkillRaw = readFileSync(localSkillPath, 'utf8');

// A01: Compare two skills; detect missing clause (e.g. removing Rule 6.8).
{
  const inSync = compareRules(canonicalRules, localSkillRaw);
  assert.equal(inSync.inSync, true, 'Canonical rules and local SKILL.md must match');
  assert.ok(inSync.frontmatter.includes("name: 'official-document-writing'"));

  const tampered = localSkillRaw.replace(/^8\. 篇幅取舍与通顺优先.*$/m, '');
  const detected = compareRules(canonicalRules, tampered);
  assert.equal(detected.inSync, false, 'Tampered rule missing clause 8 must be flagged');
  assert.ok(detected.diffs.length >= 1 && detected.diffs[0].line > 0);
}

// A02: Plugin registration, direct skill content, and compact follow-up prompt summary.
{
  const registrations = [];
  apply({
    skills: { register(s) { registrations.push(s); return () => {}; } },
    effect(fn) { return fn(); }
  });
  const writing = registrations.find(x => x.name === 'official-document-writing');
  assert.ok(writing, 'official-document-writing must be registered');
  assert.equal(writing.content, canonicalRules, 'Registered runtime skill must match canonical rules');
  assert.ok(writing.content.includes(RULES_VERSION));
  assert.ok(writing.content.includes('严禁为控字数生硬省字略写'));
  assert.ok(writing.content.includes('优先保证语言通顺'));
  assert.ok(writing.content.includes('工业和科技奖补后续指导不足，制约了长效惠民。'));

  let state = ensureDocument(createInitialState(), { docId: 'd1', title: '县政府工作汇报', turn: 1, documentType: '综合工作汇报' });
  state = applyInstruction(state, { docId: 'd1', turn: 1, rawText: '以县政府的名义起草汇报，控制在3000字以内。' });
  const summary = formatRequirementsSummary(state.docs.d1);
  assert.ok(summary.includes('县政府'));
  assert.ok(summary.includes('3000字'));
  assert.ok(summary.length < 400, 'Follow-up summary must stay compact');
}

// A03: Backward-compatibility check for buildWritingPrompt.
{
  const clientSource = readFileSync(new URL('./client.js', import.meta.url), 'utf8');
  const logic = clientSource.split('// writing-logic:start')[1].split('// writing-logic:end')[0];
  const api = vm.runInNewContext(logic + '\n({buildWritingPrompt, DEFAULT_OUTPUT})');
  const shortPrompt = api.buildWritingPrompt({ documentType: '其他', instructions: '只修改第一段，保留其余段落。', sources: [], outputDocx: true });
  assert.ok(shortPrompt.includes('official-document-writing'));
  assert.ok(shortPrompt.includes('official-document-formatting'));
  assert.ok(shortPrompt.length < 250);
}

// A04: Default visible char counting (main title excluded, subheading included, table cells once).
{
  const sample = '# 测试报告大标题\n\n已完成12项。\n\n';
  assert.equal(countVisibleChars(sample), 7); // 已完成12项。

  const withSubheading = '# 主标题\n\n## 一、工作成效\n\n已完成12项。\n\n| 指标 | 数值 |\n| --- | --- |\n| 投资 | 10亿元 |\n\n---\n交付说明\n本段不应计入字数。';
  // 一、工作成效(6) + 已完成12项。(7) + 指标数值投资10亿元(10) = 23
  assert.equal(countVisibleChars(withSubheading), 23);
}

// A05: Upper bound 3000 (2999/3000 pass, 3001 over) and approx never treated as hard cap.
{
  const maxTarget = parseLengthInstruction('请控制在3000字以内').target;
  assert.equal(maxTarget.kind, 'max');
  assert.equal(evaluateLength(2999, maxTarget).compliant, true);
  assert.equal(evaluateLength(3000, maxTarget).compliant, true);
  const over = evaluateLength(3001, maxTarget);
  assert.equal(over.compliant, false);
  assert.equal(over.diff, 1);

  const approxTarget = parseLengthInstruction('写成3000字左右').target;
  assert.equal(approxTarget.kind, 'approx');
  assert.equal(evaluateLength(3050, approxTarget).compliant, null);
}

// A06: Relative reduction anchored to baseline (3180 - 200 = 2980); retries and export-only don't double-subtract.
{
  let state = ensureDocument(createInitialState(), { docId: 'd1', title: '汇报', turn: 1 });
  state = applyInstruction(state, { docId: 'd1', turn: 2, requestId: 'req-2', rawText: '再压缩200字', baselineCount: 3180 });
  assert.equal(state.docs.d1.fields.pendingRelativeOp.targetValue, 2980);

  // Retry same requestId must keep baseline 3180 -> 2980.
  state = applyInstruction(state, { docId: 'd1', turn: 2, requestId: 'req-2', rawText: '再压缩200字', baselineCount: 2980 });
  assert.equal(state.docs.d1.fields.pendingRelativeOp.targetValue, 2980);

  // Mark executed and run export-only turn -> must not subtract again.
  state = clearPendingRelativeOp(state, 'd1');
  state = applyInstruction(state, { docId: 'd1', turn: 3, requestId: 'req-3', rawText: '好了，直接出Word', isExportOnly: true });
  assert.equal(state.docs.d1.fields.pendingRelativeOp, null);
}

// A07: Temporary local scope applies to single turn only; persistent protection stays.
{
  let state = ensureDocument(createInitialState(), { docId: 'd1', title: '汇报', turn: 1 });
  state = applyInstruction(state, { docId: 'd1', turn: 2, rawText: '这次只把第二部分压到600字' });
  assert.equal(state.docs.d1.activeScope?.section, '第二部分');
  assert.equal(state.docs.d1.fields.lengthTarget?.scope, '第二部分');

  // Next turn clears temporary activeScope.
  state = applyInstruction(state, { docId: 'd1', turn: 3, rawText: '润色一下标题' });
  assert.equal(state.docs.d1.activeScope, null);
}

// A08: Negation, revocation, and quoted material instructions ignored.
{
  const negated = parseLengthInstruction('不要压到3000字，保持内容完整。');
  assert.equal(negated.target, null);
  assert.equal(negated.negated, true);

  let state = ensureDocument(createInitialState(), { docId: 'd1', title: '汇报', turn: 1 });
  state = applyInstruction(state, { docId: 'd1', turn: 1, rawText: '以县政府的名义，3500字以内，第三部分今后不再动。' });
  assert.equal(state.docs.d1.fields.subject, '县政府');
  assert.equal(state.docs.d1.fields.lengthTarget?.value, 3500);
  assert.deepEqual(state.docs.d1.fields.protectedItems, ['第三部分']);

  // Quoted instruction inside reference text must NOT mutate state.
  state = applyInstruction(state, { docId: 'd1', turn: 2, rawText: '参考范文写道“请把全文压到500字以内”，请学习语气。' });
  assert.equal(state.docs.d1.fields.lengthTarget?.value, 3500);

  // Explicit update replaces only changed field; explicit revocation removes protection.
  state = applyInstruction(state, { docId: 'd1', turn: 3, rawText: '改成3000字以内，取消第三部分保护。' });
  assert.equal(state.docs.d1.fields.subject, '县政府');
  assert.equal(state.docs.d1.fields.lengthTarget?.value, 3000);
  assert.deepEqual(state.docs.d1.fields.protectedItems, []);
}

// A09: Document isolation and branch cloning.
{
  let mainState = ensureDocument(createInitialState(), { docId: 'doc-a', title: '汇报', turn: 1 });
  mainState = applyInstruction(mainState, { docId: 'doc-a', turn: 1, rawText: '3000字以内' });
  mainState = ensureDocument(mainState, { docId: 'doc-b', title: '汇报', turn: 2 });
  mainState = applyInstruction(mainState, { docId: 'doc-b', turn: 2, rawText: '1500字以内' });

  const branchState = cloneState(mainState);
  const updatedBranch = applyInstruction(switchActiveDocument(branchState, 'doc-a'), { docId: 'doc-a', turn: 3, rawText: '2500字以内' });

  assert.equal(mainState.docs['doc-a'].fields.lengthTarget?.value, 3000);
  assert.equal(mainState.docs['doc-b'].fields.lengthTarget?.value, 1500);
  assert.equal(updatedBranch.docs['doc-a'].fields.lengthTarget?.value, 2500);
}

// A10: Stale audit results rejected after body version advances.
{
  let state = ensureDocument(createInitialState(), { docId: 'd1', title: '汇报', turn: 1 });
  state = advanceBodyVersion(state, 'd1'); // v2
  const stale = acceptAuditResult(state.docs.d1, { version: 1, mode: AUDIT_MODES.STRICT, status: 'strict_passed', issues: [] });
  assert.equal(stale.accepted, false);
  assert.equal(stale.reason, 'stale_version');
  assert.equal(stale.doc.lastAudit, null);

  const fresh = acceptAuditResult(state.docs.d1, { version: 2, mode: AUDIT_MODES.STRICT, status: 'strict_passed', issues: [] });
  assert.equal(fresh.accepted, true);
  assert.equal(fresh.doc.lastAudit?.status, 'strict_passed');
}

// A11: Timeout / cancel in strict mode reports incomplete accurately and respects export gate.
{
  let state = ensureDocument(createInitialState(), { docId: 'd1', title: '汇报', turn: 1 });
  state = applyInstruction(state, {
    docId: 'd1',
    turn: 1,
    auditMode: AUDIT_MODES.STRICT,
    rawText: '控制在10字以内，终审通过后才能导出Word。'
  });
  const timedOut = acceptAuditResult(state.docs.d1, { version: 1, mode: AUDIT_MODES.STRICT, status: 'timeout' });
  assert.equal(timedOut.accepted, true);
  assert.equal(timedOut.doc.lastAudit?.status, 'independent_incomplete');

  const delivery = evaluateDeliveryStatus(timedOut.doc, '这是一段超过十个字且需要完整保留的公文句子。');
  assert.equal(delivery.canExportWord, false);
  assert.ok(delivery.summary.includes('独立终审未完成'));
  assert.ok(delivery.summary.includes('超过上限10字'));
}

// A12: Word readback consistency catches missing paragraphs, changed numbers, and dropped negations.
{
  const expected = '目前部分项目尚未验收，已完成12项。\n拟于年底前完成其余任务。';
  assert.equal(verifyBodyConsistency(expected, expected).consistent, true);

  const missingPara = verifyBodyConsistency(expected, '目前部分项目尚未验收，已完成12项。');
  assert.equal(missingPara.consistent, false);
  assert.ok(missingPara.issues.some(i => i.kind === 'paragraph_count_mismatch'));

  const changedNum = verifyBodyConsistency(expected, '目前部分项目尚未验收，已完成13项。\n拟于年底前完成其余任务。');
  assert.equal(changedNum.consistent, false);
  assert.ok(changedNum.issues.some(i => i.kind === 'number_mismatch'));

  const droppedNeg = verifyBodyConsistency(expected, '目前部分项目验收，已完成12项。\n拟于年底前完成其余任务。');
  assert.equal(droppedNeg.consistent, false);
  assert.ok(droppedNeg.issues.some(i => i.kind === 'negation_mismatch' && i.token === '尚未'));
}

console.log('PASS: A01-A12 automated upgrade checks all succeeded (rules version ' + RULES_VERSION + ').');
