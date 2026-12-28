import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const inject = ['skills'];
export const RULES_VERSION = '2026.12.28-v1';

const formatDirectory = fileURLToPath(new URL('./formatter/', import.meta.url));
const formatSkillFile = fileURLToPath(new URL('./formatter/SKILL.md', import.meta.url));
const formatSkillContent = readFileSync(formatSkillFile, 'utf8').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');

const writingRulesFile = fileURLToPath(new URL('./rules/official-document-writing.md', import.meta.url));
export function loadWritingRules() {
  return readFileSync(writingRulesFile, 'utf8').replace(/\r\n/g, '\n');
}
const RULES_CONTENT = loadWritingRules();

export function apply(ctx) {
  ctx.effect(() => ctx.skills.register({
    name: 'official-document-formatting',
    description: '按指定方正版式生成或保留原结构整理Word，支持同段混排、配置覆盖和原文校验。',
    source: 'runtime',
    path: formatSkillFile,
    resourceBase: { kind: 'directory', path: formatDirectory },
    content: formatSkillContent,
    invocation: { modelInvocable: true, userInvocable: true }
  }));
  if (ctx.skills) {
    ctx.effect(() => {
      return ctx.skills.register({
        name: 'official-document-writing',
        source: 'runtime',
        path: writingRulesFile,
        description: '党政机关公文及综合文字材料起草、修改与审核规范。在起草、修改、审核各类公文材料时使用。',
        whenToUse: '起草或修改党政机关公文、工作总结、班子汇报、调研报告、方案或讲话稿时使用。',
        content: RULES_CONTENT,
        invocation: { modelInvocable: true, userInvocable: true }
      });
    });
  }
}
