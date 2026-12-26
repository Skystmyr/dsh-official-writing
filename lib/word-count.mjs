// Default word-count and length-instruction utilities for @local/official-writing.
// Follows Section 04 of the upgrade plan:
// - Counts visible non-whitespace characters in body and subheadings (punctuation, digits, letters 1 each).
// - Excludes document main title (first `# ` line), headers/footers, page numbers, markdown syntax, and delivery notes.
// - Counts markdown table cells once in reading order (skips separator rows).
// - Guards against misreading negated instructions like "不要压到3000字".

export function stripMarkdownInline(line) {
  return String(line ?? '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/_([^_]+)_/g, '$1');
}

export function extractBodyLines(text, options = {}) {
  const { excludeMainTitle = true } = options;
  const rawLines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let mainTitleSkipped = false;
  let inDeliveryNotes = false;

  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;

    // Stop counting once explicit delivery-note marker begins.
    if (/^(?:---\s*)?(?:待核实事项|交付说明|审核提示|超限说明)[：:\s]*$/.test(trimmed)) {
      inDeliveryNotes = true;
      continue;
    }
    if (inDeliveryNotes) continue;

    // Skip standalone horizontal rules (markdown formatting markers).
    if (/^[-*_]{3,}$/.test(trimmed)) continue;

    // Skip markdown table separator rows.
    if (/^\|[\s:|-]+\|$/.test(trimmed)) continue;

    // Skip first level-1 heading as document main title when enabled.
    if (excludeMainTitle && !mainTitleSkipped && /^#\s+/.test(trimmed)) {
      mainTitleSkipped = true;
      continue;
    }

    // Handle markdown table row: count each cell once in reading order.
    if (/^\|.*\|$/.test(trimmed)) {
      const cells = trimmed.slice(1, -1).split('|').map(c => stripMarkdownInline(c.trim())).filter(Boolean);
      if (cells.length) out.push(cells.join(''));
      continue;
    }

    // Strip heading markers (keep subheading text).
    const withoutHeading = trimmed.replace(/^#{1,6}\s+/, '');
    out.push(stripMarkdownInline(withoutHeading));
  }
  return out;
}

export function countVisibleChars(text, options = {}) {
  const lines = extractBodyLines(text, options);
  return lines.join('').replace(/\s+/g, '').length;
}

const NEGATION_PREFIX = /(?:不要|别|勿|切勿|不能|不可|不许|无需|不用|不必|不再|取消)\s*[^，。；,.!?！？\n]{0,6}$/;
const PART_MAP = {
  '一': '第一部分',
  '二': '第二部分',
  '三': '第三部分',
  '四': '第四部分',
  '五': '第五部分',
  '六': '第六部分',
  '七': '第七部分',
  '八': '第八部分',
  '九': '第九部分',
  '十': '第十部分'
};

export function normalizeSectionName(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  const m = trimmed.match(/第([一二三四五六七八九十\d]+)部分/);
  if (m) return `第${m[1]}部分`;
  return PART_MAP[trimmed] || trimmed;
}

/**
 * Parse a user instruction into structured length constraints.
 * Returns { target, scope } where target may be null if no valid positive length instruction is found.
 */
export function parseLengthInstruction(instruction, baselineCount = null) {
  const text = String(instruction ?? '').trim();
  if (!text) return { target: null, scope: null, negated: false };

  // Strip quoted material / fenced blocks so embedded commands inside reference text are ignored.
  const cleaned = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/“[^”]*”/g, ' ')
    .replace(/"[^"]*"/g, ' ');

  // Detect explicit local scope (e.g. 只把第二部分压到600字 / 这次只改第二部分).
  let scope = null;
  const scopeMatch = cleaned.match(/(?:只(?:修改|改|把|将|压缩|压|调整)?|仅(?:修改|改|把|将|压缩|压|调整)?)\s*(第[一二三四五六七八九十\d]+部分)/);
  if (scopeMatch) {
    scope = {
      type: 'section',
      section: normalizeSectionName(scopeMatch[1]),
      temporary: true
    };
  }

  // Relative reduction: 再压缩200字 / 再减100字 / 减少150字
  const relMatch = cleaned.match(/(?:再|继续)?(?:压缩|减|精简|减少|缩减)\s*(\d+)\s*字/);
  if (relMatch) {
    const before = cleaned.slice(0, relMatch.index);
    if (NEGATION_PREFIX.test(before)) {
      return { target: null, scope, negated: true };
    }
    const delta = Number(relMatch[1]);
    const targetCount = typeof baselineCount === 'number' && Number.isFinite(baselineCount)
      ? Math.max(0, baselineCount - delta)
      : null;
    return {
      target: {
        kind: 'relative_reduce',
        delta,
        baselineCount: typeof baselineCount === 'number' ? baselineCount : null,
        value: targetCount,
        scope: scope?.section || 'full'
      },
      scope,
      negated: false
    };
  }

  // Strict exact count: 严格等于3000字 / 正好3000字 / 必须3000字
  const exactMatch = cleaned.match(/(?:严格等于|正好|恰好|必须(?:为|是))\s*(\d+)\s*字/);
  if (exactMatch) {
    const before = cleaned.slice(0, exactMatch.index);
    if (NEGATION_PREFIX.test(before)) return { target: null, scope, negated: true };
    return {
      target: { kind: 'exact', value: Number(exactMatch[1]), scope: scope?.section || 'full' },
      scope,
      negated: false
    };
  }

  // Approximate count: 3000字左右 / 大约3000字 / 约3000字
  const approxMatch = cleaned.match(/(?:大约|约)?\s*(\d+)\s*字左右|(?:大约|约)\s*(\d+)\s*字/);
  if (approxMatch) {
    const before = cleaned.slice(0, approxMatch.index);
    if (NEGATION_PREFIX.test(before)) return { target: null, scope, negated: true };
    const value = Number(approxMatch[1] || approxMatch[2]);
    return {
      target: { kind: 'approx', value, scope: scope?.section || 'full' },
      scope,
      negated: false
    };
  }

  // Upper bound: 3000字以内 / 不超过3000字 / 压到600字 / 控制在3000字以内 / 3000字以下
  const maxMatch = cleaned.match(/(?:不超过|控制在|压到|压缩到|减到|缩到|限定在)?\s*(\d+)\s*字(?:以内|以下|内)?/);
  if (maxMatch) {
    const rawMatched = maxMatch[0];
    const hasBoundCue = /(?:不超过|控制在|压到|压缩到|减到|缩到|限定在|以内|以下|内)/.test(rawMatched);
    if (hasBoundCue) {
      const before = cleaned.slice(0, maxMatch.index);
      if (NEGATION_PREFIX.test(before)) return { target: null, scope, negated: true };
      return {
        target: { kind: 'max', value: Number(maxMatch[1]), scope: scope?.section || 'full' },
        scope,
        negated: false
      };
    }
  }

  return { target: null, scope, negated: false };
}

/**
 * Evaluate actual character count against a length target.
 * Never invents arbitrary tolerance for approx targets.
 */
export function evaluateLength(actualCount, target) {
  const actual = Number(actualCount);
  if (!Number.isFinite(actual) || actual < 0) {
    throw new TypeError('actualCount must be a non-negative finite number');
  }
  if (!target || typeof target.value !== 'number') {
    return { status: 'unbounded', actual, target: null, diff: 0, compliant: true };
  }
  const value = target.value;
  const diff = actual - value;

  if (target.kind === 'max' || target.kind === 'relative_reduce') {
    return {
      status: diff <= 0 ? 'within' : 'over',
      actual,
      target: value,
      diff,
      compliant: diff <= 0
    };
  }
  if (target.kind === 'exact') {
    return {
      status: diff === 0 ? 'exact' : (diff > 0 ? 'over' : 'under'),
      actual,
      target: value,
      diff,
      compliant: diff === 0
    };
  }
  if (target.kind === 'approx') {
    return {
      status: 'approx',
      actual,
      target: value,
      diff,
      // Do not fabricate a tolerance band when the user didn't specify one.
      compliant: null
    };
  }
  return { status: 'unbounded', actual, target: value, diff, compliant: true };
}
