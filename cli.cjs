'use strict';

const { renameSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { Platform, createSeededRng } = require('./platform.cjs');

const OPTIONS = {
  directory: { type: 'string', default: join(__dirname, 'records') },
  state: { type: 'string' },
  seed: { type: 'string' },
  now: { type: 'string' },
  project: { type: 'string' },
  purpose: { type: 'string' },
  cohort: { type: 'string' },
  filter: { type: 'string' },
  receipt: { type: 'string' },
  version: { type: 'string' },
  effective: { type: 'string' },
  remove: { type: 'string' },
  id: { type: 'string' },
};

function parseJsonOption(value, label) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`${label} 必须是合法 JSON`);
  }
}

function loadPlatform(values) {
  const statePath = values.state ?? join(values.directory, '..', '.platform-state.json');
  const clockTick = values.now === undefined ? null : Number(values.now);
  if (clockTick !== null && !Number.isFinite(clockTick)) {
    throw new Error('--now 必须是数值分钟');
  }
  let counter = -1;
  const clock = () => (clockTick === null ? (counter += 1) : clockTick);
  const rng = values.seed === undefined ? Math.random : createSeededRng(values.seed);
  let platform;
  let existed = false;
  try {
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    platform = Platform.fromJSON(state, { rng, clock });
    existed = true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    platform = Platform.fromDirectory(values.directory, { rng, clock });
  }
  return {
    platform,
    save() {
      mkdirSync(dirname(statePath), { recursive: true });
      const tmp = `${statePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(platform.toJSON(), null, 2));
      renameSync(tmp, statePath);
    },
    existed,
  };
}

async function main() {
  const positionals = [];
  const values = {};
  const raw = process.argv.slice(2);
  const knownFlags = new Set(Object.keys(OPTIONS).map((name) => `--${name}`));
  // 手工解析：取值可能含连字符（cohort-a）或以 '[' 开头（--remove '["a"]'），
  // 只有精确匹配已知选项名的 token 才按选项处理，且取值只在紧邻下一位消费
  for (let i = 0; i < raw.length; i += 1) {
    const token = raw[i];
    const inline = token.startsWith('--') ? token.indexOf('=') : -1;
    const flag = inline === -1 ? token : token.slice(0, inline);
    if (inline !== -1) {
      const name = flag.slice(2);
      if (!Object.hasOwn(OPTIONS, name)) throw new Error(`未知选项：${flag}`);
      values[name] = token.slice(inline + 1);
    } else if (knownFlags.has(token)) {
      const name = token.slice(2);
      if (i + 1 >= raw.length) throw new Error(`选项 ${token} 缺少取值`);
      values[name] = raw[i + 1];
      i += 1;
    } else if (token.startsWith('--')) {
      throw new Error(`未知选项：${token}`);
    } else {
      positionals.push(token);
    }
  }
  for (const [name, option] of Object.entries(OPTIONS)) {
    if (values[name] === undefined && option.default !== undefined) {
      values[name] = option.default;
    }
  }
  const command = positionals[0];
  const { platform, save } = loadPlatform(values);
  const filter = parseJsonOption(values.filter, '--filter');
  const remove = parseJsonOption(values.remove, '--remove');
  const integer = (flag) => {
    if (values[flag] === undefined) return undefined;
    const parsed = Number(values[flag]);
    if (!Number.isFinite(parsed)) throw new Error(`--${flag} 必须是数值分钟`);
    return parsed;
  };
  let output;
  let mutated = false;

  switch (command) {
    case 'submit':
      output = await platform.submit({
        project: values.project,
        purpose: values.purpose,
        cohort: values.cohort,
        filter,
      });
      mutated = true;
      break;
    case 'claim':
      output = await platform.claim({ project: values.project, receipt: values.receipt });
      mutated = true;
      break;
    case 'query':
      output = await platform.query({ project: values.project, receipt: values.receipt });
      break;
    case 'balances':
      output = platform.scopeBalances();
      break;
    case 'notices':
      output = platform.listNotices();
      break;
    case 'correct-cohort':
      output = await platform.correctCohort({
        id: values.id,
        cohort: values.cohort,
        version: integer('version'),
        effective: integer('effective'),
        remove,
      });
      mutated = true;
      break;
    case 'revoke-access':
      output = await platform.revokeAccess({
        id: values.id,
        project: values.project,
        effective: integer('effective'),
        remove,
      });
      mutated = true;
      break;
    case 'verify':
      output = await platform.verifyReceipt({ receipt: values.receipt });
      break;
    default:
      throw new Error(`未知命令：${command ?? '(空)'}`);
  }

  if (mutated) save();
  console.log(JSON.stringify(output, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ error: error.code ?? 'ERROR', message: error.message }));
    process.exitCode = 2;
  });
}

module.exports = { loadPlatform };
