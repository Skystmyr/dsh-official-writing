import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const canonicalPath = join(rootDir, 'rules', 'official-document-writing.md');
const localSkillPath = join(homedir(), '.dsh', 'skills', 'official-document-writing', 'SKILL.md');

export function splitFrontmatter(raw) {
  const normalized = String(raw ?? '').replace(/\r\n/g, '\n');
  const m = normalized.match(/^(---\n[\s\S]*?\n---\n)\n?/);
  if (!m) return { frontmatter: '', body: normalized };
  return { frontmatter: m[1], body: normalized.slice(m[0].length) };
}

export function diffLines(expected, actual) {
  const exp = expected.replace(/\r\n/g, '\n').trimEnd().split('\n');
  const act = actual.replace(/\r\n/g, '\n').trimEnd().split('\n');
  const max = Math.max(exp.length, act.length);
  const diffs = [];
  for (let i = 0; i < max; i += 1) {
    if (exp[i] !== act[i]) {
      diffs.push({
        line: i + 1,
        expected: exp[i] ?? '<EOF>',
        actual: act[i] ?? '<EOF>'
      });
    }
  }
  return diffs;
}

export function compareRules(canonicalText, skillRawText) {
  const { frontmatter, body } = splitFrontmatter(skillRawText);
  const diffs = diffLines(canonicalText, body);
  return {
    inSync: diffs.length === 0,
    frontmatter,
    diffs
  };
}

const args = process.argv.slice(2);
const mode = args.includes('--write') ? 'write' : 'check';
const targetIdx = args.indexOf('--target');
const targetPath = targetIdx >= 0 && args[targetIdx + 1] ? resolve(args[targetIdx + 1]) : localSkillPath;

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (!existsSync(canonicalPath)) {
    console.error(`Missing canonical rules file: ${canonicalPath}`);
    process.exit(1);
  }
  const canonicalText = readFileSync(canonicalPath, 'utf8').replace(/\r\n/g, '\n').trimEnd() + '\n';

  if (mode === 'write') {
    const existingRaw = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : '';
    const { frontmatter } = splitFrontmatter(existingRaw);
    const defaultFm = `---\nname: 'official-document-writing'\ndescription: '党政机关公文及综合文字材料起草、修改与审核规范。在起草、修改、审核各类公文材料时使用。'\nwhenToUse: '起草或修改党政机关公文、工作总结、班子汇报、调研报告、方案或讲话稿时使用。'\n---\n`;
    const nextContent = (frontmatter || defaultFm) + '\n' + canonicalText;
    writeFileSync(targetPath, nextContent, 'utf8');
    console.log(`SYNCED: ${targetPath} <- ${canonicalPath}`);
    process.exit(0);
  }

  if (!existsSync(targetPath)) {
    console.error(`MISSING: ${targetPath}`);
    process.exit(1);
  }
  const skillRaw = readFileSync(targetPath, 'utf8');
  const result = compareRules(canonicalText, skillRaw);
  if (!result.inSync) {
    console.error(`OUT_OF_SYNC: ${targetPath} differs from ${canonicalPath} (${result.diffs.length} line(s))`);
    for (const d of result.diffs.slice(0, 10)) {
      console.error(`  L${d.line}: expected=${JSON.stringify(d.expected)} | actual=${JSON.stringify(d.actual)}`);
    }
    process.exit(1);
  }
  console.log(`IN_SYNC: ${canonicalPath} == ${targetPath}`);
}
