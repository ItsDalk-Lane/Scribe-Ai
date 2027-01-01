// 离线检查设计资料。只使用虚构样例，既不调用模型也不访问用户会话。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Validator } from '@cfworker/json-schema';

const read = name => readFileSync(new URL(name, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const spec = JSON.parse(read('contracts.json'));
const cases = JSON.parse(read('cases.json'));
const filename = '记忆系统提示词设计与实现规范.md';
const guide = read('../' + filename);
const stages = Object.keys(spec.stages);
const marker = '{{payload_json}}';
const parts = { policy: ['system'], block: ['template'], tool: ['description'],
  background: ['system', 'user'], deep: ['system', 'user'], judge: ['system', 'user'] };

assert.equal(spec.version, cases.version);
assert.ok(guide.includes('· ' + spec.version + '**'));
assert.ok(read('../README.md').includes('](./' + filename + ')'), '主文档未引用规范');
assert.equal(stages.length, 15);
const sections = new Map();
for (const [, name, format, body] of guide.matchAll(/^<!-- ((?:prompt|example):[A-Z]+\.[a-z]+) -->\n\x60{3}(text|json)\n([\s\S]*?)\n\x60{3}$/gm)) {
  assert.ok(!sections.has(name) && body.trim(), '空正文或重复标记 ' + name);
  assert.equal(format, name.startsWith('prompt:') ? 'text' : 'json');
  sections.set(name, body);
}
function take(name) {
  assert.ok(sections.has(name), '缺少正文或样例 ' + name);
  const body = sections.get(name);
  sections.delete(name);
  return body;
}
function serialize(data) {
  return JSON.stringify(data).replace(/[<>&\u2028\u2029]/g, c =>
    '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}
function render(template, data) {
  // 使用回调，数据中的 $& 和占位符都不参与模板处理。
  return template.replace(marker, () => serialize(data));
}
const validators = {};
let count = 0;
for (const id of stages) {
  const stage = spec.stages[id];
  const first = cases.examples.find(c => c.stage === id);
  assert.ok(first && cases.rejects.some(c => c.stage === id), '缺少正反例 ' + id);
  stage.prompts = {};
  for (const part of parts[stage.kind]) {
    const body = take('prompt:' + id + '.' + part);
    const dynamic = ['template', 'user'].includes(part);
    assert.deepEqual(body.match(/\{\{[^{}]+\}\}/g) ?? [], dynamic ? [marker] : [], id);
    stage.prompts[part] = body;
    count++;
  }
  validators[id] = {};
  for (const side of ['input', 'output']) {
    assert.deepEqual(JSON.parse(take('example:' + id + '.' + side)), first[side], '示例不同步 ' + id);
    const schema = { $schema: spec.dialect, $defs: spec.$defs, ...stage[side] };
    validators[id][side] = new Validator(schema, '2020-12');
  }
}
assert.equal(count, 25);
assert.equal(sections.size, 0, '存在未声明的正文或示例');
assert.ok(guide.includes(cases.examples.length + ' 个预期行为样例和 ' + cases.rejects.length + ' 个拒绝样例'));

const contains = (list, allowed) => list.every(id => allowed.includes(id));
const unique = ids => ids.length === new Set(ids).size;
const ids = rows => rows.map(row => row.id);
const validDay = day => day == null || (Number.isFinite(Date.parse(day)) &&
  new Date(day).toISOString().slice(0, 10) === day);
function supported(candidate, evidence) {
  if (!contains(candidate.refs, ids(evidence))) return false;
  const cited = evidence.filter(row => candidate.refs.includes(row.id));
  const quoted = candidate.quote && cited.some(row =>
    row.kind === 'user' && row.text.includes(candidate.quote));
  if (candidate.quote && !quoted) return false;
  const verified = cited.some(row => row.kind === 'verified');
  if (candidate.kind === 'method') return verified;
  if (candidate.kind === 'belief') return Boolean(quoted);
  return Boolean(quoted || verified);
}
function validInput(stage, input) {
  if(stage==='WIKI') {
    const props=spec.stages.WIKI.input.properties;
    if(input.structure && props.structure.enum[props.purpose.enum.indexOf(input.purpose)]!==input.structure) return false;
    if(input.documents?.some(doc=>!input.items.some(card=>card.id===doc.id))) return false;
  }
  const cards = input.items ?? input.current ?? [];
  const evidence = input.evidence ?? [];
  if (!unique(ids(cards)) || !unique(ids(evidence)) ||
      ![...cards, ...evidence].every(row => validDay(row.at))) return false;
  if (['RESIDENT', 'RECONCILE', 'DREAM', 'WIKI'].includes(stage) &&
      cards.some(row => row.scope === 'task')) return false;
  if (['RECONCILE', 'DREAM', 'WIKI'].includes(stage) &&
      new Set(cards.map(row => row.scope)).size > 1) return false;
  if (stage === 'SCREEN') return Object.keys(input.scenes).every((id,i) => id === 'P'+(i+1));
  if (stage === 'EQUIVALENCE') return input.options.every((o,i) => o.id === 'P'+(i+1));
  if (stage === 'RECONCILE') return supported(input.candidate, evidence);
  if (stage === 'SEARCH') return validDay(input.after) && validDay(input.before) &&
    (!input.after || !input.before || input.after <= input.before);
  if (stage === 'MAIN') {
    return validInput('RESIDENT', input.resident) && validInput('RECALL', input.recall) &&
      (input.entry !== 'chat' || [...input.resident.items, ...input.recall.items].every(
        row => ['personal', 'conversation'].includes(row.scope)));
  }
  return true;
}
function validDeep(analysis, cards, limit) {
  const { selected, facts, inferences, advice } = analysis;
  return selected.length <= limit && contains(selected, ids(cards)) &&
    [...facts, ...inferences].every(row => contains(row.ids, selected)) &&
    (selected.length > 0 || (!advice && analysis.gaps.length > 0));
}
// 只验证可以由样例数据直接判断的约束。权限、语义蕴含和来源独立性仍需产品测试。
function validResult(stage, input, out, env) {
  const cardIds = ids(input.items ?? []);
  switch (stage) {
    case 'MAIN':
      if (out.search) return input.entry === 'agent';
      if (out.write) return input.entry !== 'plan' && input.user.includes(out.write.quote) &&
        !(input.entry === 'chat' && out.write.scope === 'workspace');
      return Boolean(out.reply);
    case 'RESIDENT': {
      if (!input.items.length) return out === '';
      const lines = prefix => input.items.filter(item => item.id.startsWith(prefix)).map(item => item.text);
      const view = ['个人铁律', ...lines('R'), '主题目录', ...lines('T')].join('\n')
        .replace(/[<>&\u2028\u2029]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
      return out === spec.stages.RESIDENT.prompts.template.replace(marker, () => view);
    }
    case 'RECALL': {
      const template = spec.stages[stage].prompts.template;
      return out === (input.items.length ? render(template, input) : '');
    }
    case 'SEARCH': {
      const mode = input.mode ?? 'fast';
      if (out.status === 'pending') return mode === 'deep';
      if (out.status !== 'ok') return true;
      if (out.items.length > (input.limit ?? 5) || !unique(ids(out.items))) return false;
      if (mode !== 'source' && out.excerpt || mode !== 'detail' && out.detail) return false;
      if (mode === 'source' && !(out.excerpt?.ref === input.ref &&
          out.items.some(card => card.id === input.id && card.refs.includes(input.ref)))) return false;
      if (mode === 'detail' && !(out.items.length === 1 && out.items[0].id === input.id)) return false;
      if (mode !== 'deep') return out.analysis === null;
      return out.analysis !== null && validDeep(out.analysis, out.items, input.limit ?? 5) &&
        contains(ids(out.items), out.analysis.selected);
    }
    case 'WRITE':
      if (out.status !== 'applied') return true;
      if (!env?.user.includes(input.quote) || input.pin || input.scope === 'personal') return false;
      if (['correct', 'disable', 'forget'].includes(input.action))
        return out.id === input.id && out.v > input.expectedVersion;
      if (input.action === 'supersede') return out.id !== input.id;
      return true;
    case 'EXTRACT':
      return unique(out.candidates.map(c => c.cid)) &&
        out.candidates.every(candidate => supported(candidate, input.evidence));
    case 'REPHRASE': return true;
    case 'SCREEN': {
      const labels = [...out.keep, ...out.drop];
      return unique(labels) && labels.length === Object.keys(input.scenes).length && contains(labels,Object.keys(input.scenes));
    }
    case 'EQUIVALENCE':
      return out.pairs.length === input.options.length && unique(ids(out.pairs)) &&
        contains(ids(out.pairs), ids(input.options)) &&
        out.pairs.every(p => (p.relation === 'same') === (p.forward && p.backward));
    case 'RECONCILE':
      if (!contains(out.refs, input.candidate.refs)) return false;
      if (!out.target) return ['add', 'review', 'ignore'].includes(out.action);
      return out.action !== 'add' && input.current.some(row =>
        row.id === out.target.id && row.v === out.target.v);
    case 'DREAM':
      return out.proposals.every(p => {
        const refs = input.items.filter(row => p.ids.includes(row.id)).flatMap(row => row.refs);
        if (!contains(p.ids, cardIds) || !contains(p.refs, refs) ||
            !contains(p.refs, ids(input.evidence))) return false;
        if (p.type === 'skill' && !input.skills) return false;
        if (['merge', 'link'].includes(p.type) && p.ids.length < 2) return false;
        if (['method', 'pattern', 'pin', 'skill'].includes(p.type) &&
            (p.ids.length < 2 || p.refs.length < 2)) return false;
        if (['method', 'skill'].includes(p.type))
          return input.evidence.filter(e => p.refs.includes(e.id) && e.kind === 'verified').length >= 2;
        return true;
      });
    case 'WIKI':
      if (input.verify) {
        if (!out.verdict) return false;
        if (out.verdict !== 'supported') return !out.evidence.length;
        return out.evidence.length === input.verify.ids.length && out.evidence.every((e,i) =>
          e.part === i && e.id === input.verify.ids[i] && input.items.some(item =>
            item.id === e.id && e.text === item.text && e.when === item.when &&
            e.role === (/例外|没有此规则|不适用/u.test(item.text) ? 'exception' : 'statement')));
      }
      if (out.verdict) return false;
      return contains(out.links, cardIds) && (out.topics ?? []).every(id => input.candidates?.some(c => c.id === id)) &&
        (input.verify?.ids ?? []).every(id => cardIds.includes(id)) &&
        (input.previous ?? []).every(ids => contains(ids, cardIds)) &&
        out.summary.every(row => contains(row.ids, cardIds)) &&
        out.timeline.every((row, i) => (!i || out.timeline[i - 1].at <= row.at) &&
          row.ids.every(id => input.items.some(c => c.id === id && c.at === row.at)));
    case 'DEEP':
      return validDeep(out, input.items, input.maxSelected) &&
        (input.goal !== 'answer' || !out.advice);
    case 'FACT':
    case 'USE': {
      const response = input.answer ?? input.response;
      if (out.verdict === 'applied' && !input.target || out.verdict === 'irrelevant_ok' && input.target)
        return false;
      const required = ['pass', 'applied', 'misused', 'irrelevant_ok'].includes(out.verdict);
      return (!required || out.spans.length > 0) && out.spans.every(span => response.includes(span));
    }
    default: throw new Error('未知阶段 ' + stage);
  }
}

function rejectedAt({ stage, input, output, env }) {
  const rules = validators[stage];
  if (!rules.input.validate(input).valid) return 'input';
  if (!validInput(stage, input)) return 'inputSemantic';
  if (!rules.output.validate(output).valid) return 'output';
  return validResult(stage, input, output, env) ? null : 'semantic';
}
// 用同一组虚构资料跨过旧的固定输入大小、16 条证据与 4 条候选限制。
const evidence = Array.from({ length: 17 }, (_, i) => ({
  id: 'U' + (i + 1), kind: 'user', at: '2026-06-03',
  text: '今后按清单' + (i + 1) + '核对数量。' + '这项用于复核虚构库存。'.repeat(50),
}));
const candidates = evidence.slice(0, 5).map(({ id, text }, i) => ({
  cid: 'C' + (i + 1), kind: 'belief', subject: '清单' + (i + 1), topic: '盘点',
  summary: text.split('。')[0], when: '核对数量', refs: [id], quote: text.split('。')[0],
  steps: [], result: '', limit: '',
}));
const largeInput = { stage: 'EXTRACT', input: { evidence }, output: { candidates } };
assert.ok(Buffer.byteLength(serialize(largeInput.input)) > 25000);
assert.equal(rejectedAt(largeInput), null);
assert.equal(rejectedAt({ ...largeInput, input: { evidence: evidence.slice(1) } }), 'semantic');

const fixtures = new Map();
let maxBytes = 0;
for (const example of cases.examples) {
  const key = example.stage + '/' + example.name;
  assert.ok(!fixtures.has(key), '重复样例 ' + key);
  assert.equal(rejectedAt(example), null, '正向样例失败 ' + key);
  const { system, user } = spec.stages[example.stage].prompts;
  if (user) {
    const message = render(user, example.input);
    assert.deepEqual(JSON.parse(message.slice(message.indexOf('\n') + 1)), example.input, key);
    const bytes = Buffer.byteLength(system) + Buffer.byteLength(message);
    if (example.stage === 'DEEP') assert.ok(bytes <= 12000, '深度回忆样例两段消息超预算 ' + key);
    maxBytes = Math.max(bytes, maxBytes);
  }
  fixtures.set(key, example);
}
for (const { stage, name, check, base, replace } of cases.rejects) {
  const from = fixtures.get(stage + '/' + base);
  assert.ok(from && ['input', 'inputSemantic', 'output', 'semantic'].includes(check), name);
  const side = check.startsWith('input') ? 'input' : 'output';
  assert.equal(rejectedAt({ ...from, [side]: replace }), check, '拒绝样例失败 ' + stage + '/' + name);
}
if (process.argv.includes('--export')) {
  process.stdout.write(JSON.stringify(spec, null, 2) + '\n');
} else {
  process.stdout.write('通过离线校验，版本 ' + spec.version + '，' + stages.length + ' 个环节，' + count +
    ' 段正文，' + cases.examples.length + ' 个行为样例，' + cases.rejects.length + ' 个拒绝样例。\n' +
    '独立请求样例两段消息合计最大 ' + maxBytes + ' 字节。未调用模型，未测试产品运行时。\n');
}
