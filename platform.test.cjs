'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, beforeEach } = require('node:test');

const {
  Platform,
  createSeededRng,
  laplaceSample,
  computeNoisyCount,
  canonicalFilter,
} = require('./platform.cjs');

const recordsDir = join(__dirname, 'records');

/* ------------------------- 合成目录夹具 ------------------------- */

function makeRecords(overrides = {}) {
  const cohorts = [
    {
      id: 'cohort-a',
      version: 1,
      protection: ['all', 'north'],
      members: ['a', 'b', 'c', 'd'],
    },
    {
      id: 'cohort-b',
      version: 1,
      protection: ['all', 'trial'],
      members: ['c', 'd', 'e', 'f'],
    },
    {
      id: 'members',
      rows: [
        { member: 'a', cohort_group: 'treatment', site: 'north' },
        { member: 'b', cohort_group: 'control', site: 'north' },
        { member: 'c', cohort_group: 'treatment', site: 'north' },
        { member: 'd', cohort_group: 'control', site: 'north' },
        { member: 'e', cohort_group: 'treatment', site: 'south' },
        { member: 'f', cohort_group: 'control', site: 'south' },
      ],
    },
  ];
  const budgets = [
    {
      id: 'policy',
      unit: 100,
      cost: 25,
      lower_floor: 0,
      public_min_scope: 2,
      predicate_fields: ['cohort_group', 'site'],
      eligible_values: {
        cohort_group: ['control', 'treatment'],
        site: ['north', 'south'],
      },
      semantics: '字段之间为合取；同字段的集合为析取',
      noise: '标准 Laplace 计数机制，敏感度 1，epsilon=cost/unit，取最近整数，负数截为零',
    },
    { id: 'all', remaining: 25, public_size: 6 },
    { id: 'north', remaining: 50, public_size: 4 },
    { id: 'trial', remaining: 25, public_size: 4 },
    { id: 'project-1', allowed: ['cohort-a', 'cohort-b'], purpose: 'review' },
    { id: 'project-2', allowed: ['cohort-b'], purpose: 'reproduce' },
  ];
  return { cohorts, budgets, receipts: [], ...overrides };
}

let now;
let platform;

beforeEach(() => {
  now = 10;
  platform = Platform.fromRecords(makeRecords(), {
    rng: createSeededRng(42),
    clock: () => now,
  });
});

/* --------------------- 登记资料与历史交付 --------------------- */

test('从真实资料启动：历史签收可核对且不可变，更正版本已登记', async () => {
  const live = Platform.fromDirectory(recordsDir, { clock: () => 40 });
  const old = await live.verifyReceipt({ receipt: 'old-count' });
  assert.equal(old.result, 5);
  assert.equal(old.immutable, true);

  const versions = live.toJSON().cohortVersions.filter((v) => v.cohort === 'cohort-a');
  assert.deepEqual(versions.map((v) => v.version), [1, 2]);
  assert.ok(!versions[1].members.includes('a'));
  assert.deepEqual(live.listNotices().map((n) => n.id).sort(),
    ['edition-2', 'permission-update']);
});

test('权限更正生效后失去队列：未领取占用退费，已交付历史数值仍可按原定义查验', async () => {
  const live = Platform.fromDirectory(recordsDir, { clock: () => 40 });
  const claimed = await live.claim({ project: 'project-1', receipt: 'old-count' });
  // cohort-a 仍授权，历史数值可按原定义查验
  assert.equal(claimed.result, 5);
  assert.equal(claimed.version, 0);

  // permission-update 在第 35 分钟移除 project-1 对 cohort-b 的授权
  await assert.rejects(
    () => live.submit({ project: 'project-1', purpose: 'review', cohort: 'cohort-b' }),
    /无权/,
  );

  // 在权限变更生效前提交的未领取签收，生效后被解除并退费
  const early = Platform.fromDirectory(recordsDir, { clock: () => 30 });
  const pending = await early.submit({
    project: 'project-1', purpose: 'review', cohort: 'cohort-b',
  });
  const frozen = JSON.stringify(early.toJSON());
  const later = Platform.fromJSON(JSON.parse(frozen), { clock: () => 40 });
  const receipt = await later.query({ project: 'project-1', receipt: pending.receipt });
  assert.equal(receipt.status, 'released');
  assert.equal(receipt.releaseReason, 'access-removed');
  assert.equal(later.scopeBalances().find((s) => s.id === 'all').remaining, 25);
  assert.equal(later.scopeBalances().find((s) => s.id === 'trial').remaining, 25);
});

/* ------------------------- 条件规范化 ------------------------- */

test('值顺序、重复值、全量集合与省略字段是同一公开条件', async () => {
  const canonical = canonicalFilter({
    site: ['south', 'north', 'north'],
    cohort_group: ['treatment', 'control'],
  }, platform.policy);
  assert.deepEqual(canonical, {});

  const r1 = await platform.submit({
    project: 'project-1', purpose: 'review', cohort: 'cohort-a',
    filter: { site: ['north', 'north'], cohort_group: ['treatment'] },
  });
  const r2 = await platform.submit({
    project: 'project-1', purpose: 'review', cohort: 'cohort-a',
    filter: { cohort_group: ['treatment'], site: ['north'] },
  });
  assert.equal(r1.receipt, r2.receipt);

  const balances = platform.scopeBalances();
  assert.equal(balances.find((s) => s.id === 'all').remaining, 0);
  assert.equal(balances.find((s) => s.id === 'north').remaining, 25);
});

test('未知字段与不允许的值被拒绝，且不扣任何额度', async () => {
  await assert.rejects(
    () => platform.submit({
      project: 'project-1', purpose: 'review',
      cohort: 'cohort-a', filter: { member: ['a'] },
    }),
    /不支持的筛选字段/,
  );
  await assert.rejects(
    () => platform.submit({
      project: 'project-1', purpose: 'review',
      cohort: 'cohort-a', filter: { site: ['east'] },
    }),
    /允许值之外/,
  );
  const balances = platform.scopeBalances();
  assert.equal(balances.find((s) => s.id === 'all').remaining, 25);
});

/* --------------------- 授权、用途、小组门槛 --------------------- */

test('未授权队列与用途不符被拒绝，平台不执行任意表达式', async () => {
  await assert.rejects(
    () => platform.submit({ project: 'project-2', purpose: 'reproduce', cohort: 'cohort-a' }),
    /无权/,
  );
  await assert.rejects(
    () => platform.submit({ project: 'project-1', purpose: 'reproduce', cohort: 'cohort-a' }),
    /用途/,
  );
});

test('小组门槛按目录公开人数核对，不能靠私有筛选缩小范围', async () => {
  const narrow = Platform.fromRecords(makeRecords({
    budgets: [
      makeRecords().budgets[0],
      { id: 'all', remaining: 100, public_size: 1 },
      { id: 'north', remaining: 100, public_size: 4 },
      { id: 'trial', remaining: 100, public_size: 4 },
      { id: 'project-1', allowed: ['cohort-a'], purpose: 'review' },
    ],
  }), { clock: () => now, rng: createSeededRng(1) });
  await assert.rejects(
    () => narrow.submit({
      project: 'project-1', purpose: 'review', cohort: 'cohort-a',
      filter: { cohort_group: ['treatment'] }, // 命中 2 人，但 all 的公开人数只有 1
    }),
    /小组门槛/,
  );
});

/* --------------------- 交叠范围与共享额度 --------------------- */

test('两个队列共享 all 池：交叠范围逐次扣费', async () => {
  await platform.submit({ project: 'project-1', purpose: 'review', cohort: 'cohort-a' });
  assert.equal(scope('all').remaining, 0);
  assert.equal(scope('north').remaining, 25);

  await assert.rejects(
    () => platform.submit({ project: 'project-2', purpose: 'reproduce', cohort: 'cohort-b' }),
    /额度不足/,
  );
  // 失败不产生部分扣费：trial 未受影响
  assert.equal(scope('trial').remaining, 25);
});

test('任一覆盖范围额度不足时全部不生效（原子性）', async () => {
  const tight = Platform.fromRecords(makeRecords({
    budgets: [
      makeRecords().budgets[0],
      { id: 'all', remaining: 100, public_size: 6 },
      { id: 'north', remaining: 20, public_size: 4 }, // 低于单次费用 25
      { id: 'trial', remaining: 100, public_size: 4 },
      { id: 'project-1', allowed: ['cohort-a'], purpose: 'review' },
    ],
  }), { clock: () => now, rng: createSeededRng(7) });
  await assert.rejects(
    () => tight.submit({ project: 'project-1', purpose: 'review', cohort: 'cohort-a' }),
    /额度不足/,
  );
  assert.equal(tight.scopeBalances().find((s) => s.id === 'all').remaining, 100);
  assert.equal(tight.scopeBalances().find((s) => s.id === 'north').remaining, 20);
});

test('合法并发查询不会各自花掉同一份额度', async () => {
  const request = { project: 'project-1', purpose: 'review', cohort: 'cohort-a' };
  const [r1, r2] = await Promise.all([
    platform.submit(request),
    platform.submit(request),
  ]);
  assert.equal(r1.receipt, r2.receipt);
  assert.equal(scope('all').remaining, 0);
  assert.equal(scope('north').remaining, 25);
});

/* --------------------- 签收、噪声与断开恢复 --------------------- */

test('噪声按 Laplace 契约只生成一次，重领得到同一个数', async () => {
  const pending = await platform.submit({
    project: 'project-1', purpose: 'review', cohort: 'cohort-a',
  });
  assert.equal(pending.status, 'pending');
  assert.equal(pending.result, undefined); // 未领取前不公开数值

  const calls = [];
  const spy = Platform.fromRecords(makeRecords(), {
    rng: () => {
      calls.push(1);
      return 0.4;
    },
    clock: () => now,
  });
  await spy.submit({ project: 'project-1', purpose: 'review', cohort: 'cohort-a' });
  assert.equal(calls.length, 1);

  const first = await platform.claim({ project: 'project-1', receipt: pending.receipt });
  const second = await platform.claim({ project: 'project-1', purpose: 'review', receipt: pending.receipt });
  assert.equal(first.status, 'delivered');
  assert.equal(first.result, second.result);
  assert.equal(second.settledAt, first.settledAt);
});

test('同一次披露换合法写法也不产生可合并的独立噪声', async () => {
  const first = await platform.submit({
    project: 'project-1', purpose: 'review', cohort: 'cohort-a',
    filter: { site: ['north'] },
  });
  const second = await platform.submit({
    project: 'project-1', purpose: 'review', cohort: 'cohort-a',
    filter: { site: ['north'], cohort_group: ['control', 'treatment'] },
  });
  assert.equal(first.receipt, second.receipt);
  const claimed = await platform.claim({ project: 'project-1', receipt: first.receipt });
  const audit = await platform.verifyReceipt({ receipt: first.receipt });
  assert.equal(claimed.result, audit.result);
  assert.equal(audit.trueCount, 4);
  assert.equal(audit.epsilon, 0.25);
  assert.equal(audit.scale, 4);
});

test('结果按真实计数加噪声并做四舍五入与零截断', () => {
  const policy = platform.policy;
  // u=0.5 时拉普拉斯增量为 0
  assert.equal(computeNoisyCount(4, policy, () => 0.5), 4);
  // 负向大噪声被下截断
  assert.equal(computeNoisyCount(0, policy, () => 0.0001), 0);
  // 每个样本用独立随机源，检验零均值与尺度参数（敏感度/epsilon=4）
  const samples = Array.from({ length: 4000 }, (_, i) =>
    laplaceSample(createSeededRng(1000 + i), 4));
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  const meanAbs = samples.reduce((a, b) => a + Math.abs(b), 0) / samples.length;
  assert.ok(Math.abs(mean) < 0.2, `均值应接近 0，实际 ${mean}`);
  assert.ok(Math.abs(meanAbs - 4) < 0.35, `平均绝对偏差应接近尺度 4，实际 ${meanAbs}`);
});

/* --------------------- 更正与不可变 --------------------- */

test('队列更正按更高版本登记：新条件走新版本，旧签收数值不变', async () => {
  const rich = Platform.fromRecords(makeRecords({
    budgets: richBudgets({ 'project-1': ['cohort-a'] }),
  }), { rng: createSeededRng(42), clock: () => now });
  const before = await rich.submit({
    project: 'project-1', purpose: 'review', cohort: 'cohort-a',
  });
  const oldResult = (await rich.claim({ project: 'project-1', receipt: before.receipt })).result;

  now = 20;
  await rich.correctCohort({
    cohort: 'cohort-a', version: 2, effective: 20, remove: ['a'],
  });
  const audit = await rich.verifyReceipt({ receipt: before.receipt });
  assert.equal(audit.result, oldResult);
  assert.equal(audit.version, 1);

  const after = await rich.submit({
    project: 'project-1', purpose: 'review', cohort: 'cohort-a',
  });
  assert.notEqual(after.receipt, before.receipt);
  assert.equal(after.version, 2);
  const afterAudit = await rich.verifyReceipt({ receipt: after.receipt });
  assert.equal(afterAudit.trueCount, 3);
});

test('拒绝非递增版本，且未领取占用在更正生效时退费', async () => {
  const pending = await platform.submit({
    project: 'project-1', purpose: 'review', cohort: 'cohort-a',
  });
  assert.equal(scope('all').remaining, 0);
  now = 20;
  await assert.rejects(
    () => platform.correctCohort({ cohort: 'cohort-a', version: 1, effective: 20 }),
    /更高版本|必须高于/,
  );
  await platform.correctCohort({ cohort: 'cohort-a', version: 2, effective: 20, remove: ['b'] });
  const view = await platform.query({ project: 'project-1', receipt: pending.receipt });
  assert.equal(view.status, 'released');
  assert.equal(scope('all').remaining, 25);
  assert.equal(scope('north').remaining, 50);
  await assert.rejects(
    () => platform.claim({ project: 'project-1', receipt: pending.receipt }),
    /解除占用/,
  );
});

test('未来生效的更正在生效前不改变当前版本', async () => {
  const rich = Platform.fromRecords(makeRecords({
    budgets: richBudgets({ 'project-1': ['cohort-a'] }),
  }), { rng: createSeededRng(42), clock: () => now });
  await rich.correctCohort({
    cohort: 'cohort-a', version: 2, effective: 30, remove: ['a'],
  });
  const view = await rich.submit({
    project: 'project-1', purpose: 'review', cohort: 'cohort-a',
  });
  assert.equal(view.version, 1);
  now = 30;
  const next = await rich.submit({
    project: 'project-1', purpose: 'review', cohort: 'cohort-a',
  });
  assert.equal(next.version, 2);
});

/* --------------------- 跨项目隔离 --------------------- */

test('不能靠相同编号拿到另一项目的结果，失败回报不暴露签收存在', async () => {
  const mine = await platform.submit({
    project: 'project-1', purpose: 'review', cohort: 'cohort-a',
  });
  await assert.rejects(
    () => platform.query({ project: 'project-2', receipt: mine.receipt }),
    /无权访问/,
  );
  await assert.rejects(
    () => platform.query({ project: 'project-2', receipt: 'does-not-exist' }),
    /无权访问/,
  );
  await assert.rejects(
    () => platform.claim({ project: 'project-2', receipt: mine.receipt }),
    /无权访问/,
  );
});

test('目录显式授权的共享范围允许两个项目共用同一份已确定结果', async () => {
  const shared = Platform.fromRecords({
    cohorts: makeRecords().cohorts,
    budgets: [
      ...makeRecords().budgets,
      { id: 'share-1', type: 'share', projects: ['project-1', 'project-2'], cohorts: ['cohort-b'] },
    ],
    receipts: [],
  }, { clock: () => now, rng: createSeededRng(3) });

  const one = await shared.submit({
    project: 'project-1', purpose: 'review', cohort: 'cohort-b',
  });
  await shared.claim({ project: 'project-1', receipt: one.receipt });
  const other = await shared.query({ project: 'project-2', receipt: one.receipt });
  assert.equal(other.receipt, one.receipt);
  assert.equal(other.result, (await shared.verifyReceipt({ receipt: one.receipt })).result);
});

/* --------------------- 持久化与命令行 --------------------- */

test('状态持久化：断开后按同一签收恢复，不增加披露', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'platform-state-'));
  const state = join(dir, 'state.json');
  try {
    const first = Platform.fromRecords(makeRecords(), {
      rng: createSeededRng(5), clock: () => 1,
    });
    const pending = await first.submit({
      project: 'project-1', purpose: 'review', cohort: 'cohort-a',
    });
    writeFileSync(state, JSON.stringify(first.toJSON()));

    const restored = Platform.fromJSON(JSON.parse(readFileSync(state, 'utf8')), {
      rng: createSeededRng(999), // 即使换随机源也不能重算
      clock: () => 2,
    });
    const delivered = await restored.claim({ project: 'project-1', receipt: pending.receipt });
    const original = await first.verifyReceipt({ receipt: pending.receipt });
    assert.equal(delivered.result, original.result);
    assert.equal(delivered.settledAt, 2);
    assert.equal(restored.scopeBalances().find((s) => s.id === 'all').remaining, 0);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('命令行端到端：提交、断开重领、余额、更正、核对', () => {
  const dir = mkdtempSync(join(tmpdir(), 'platform-cli-'));
  const state = join(dir, 'state.json');
  const records = join(dir, 'records');
  mkdir(records);
  const data = makeRecords();
  writeFileSync(join(records, 'cohorts.json'), JSON.stringify(data.cohorts));
  writeFileSync(join(records, 'budgets.json'), JSON.stringify(data.budgets));
  writeFileSync(join(records, 'receipts.json'), JSON.stringify(data.receipts));
  try {
    const run = (args) => JSON.parse(execFileSync(process.execPath, [join(__dirname, 'cli.cjs'), ...args], {
      encoding: 'utf8',
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    }));
    const base = ['--directory', records, '--state', state, '--seed', '11'];

    const submitted = run([
      ...base, 'submit',
      '--project', 'project-1', '--purpose', 'review', '--cohort', 'cohort-a',
      '--filter', '{"site":["north","north"]}',
    ]);
    assert.equal(submitted.status, 'pending');

    const balances = run([...base, 'balances']);
    assert.equal(balances.find((s) => s.id === 'all').remaining, 0);

    // 重试同一定义：同一签收、同一余额
    const retry = run([
      ...base, 'submit',
      '--project', 'project-1', '--purpose', 'review', '--cohort', 'cohort-a',
      '--filter', '{"cohort_group":["treatment","control"],"site":["north"]}',
    ]);
    assert.equal(retry.receipt, submitted.receipt);
    assert.equal(run([...base, 'balances']).find((s) => s.id === 'all').remaining, 0);

    // 模拟另一个进程（客户端断开后恢复）领取
    const claimed = run([...base, 'claim', '--project', 'project-1', '--receipt', submitted.receipt]);
    assert.equal(claimed.status, 'delivered');
    assert.equal(typeof claimed.result, 'number');
    assert.equal(
      run([...base, 'claim', '--project', 'project-1', '--receipt', submitted.receipt]).result,
      claimed.result,
    );

    // 管理者更正与核对
    const notice = run([
      ...base, 'correct-cohort',
      '--cohort', 'cohort-a', '--version', '2', '--effective', '50', '--remove', '["a"]',
    ]);
    assert.equal(notice.version, 2);
    const audit = run([...base, 'verify', '--receipt', submitted.receipt]);
    assert.equal(audit.result, claimed.result);
    assert.equal(audit.trueCount, 4);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('命令行对无权访问返回统一错误且不泄露签收存在', () => {
  const dir = mkdtempSync(join(tmpdir(), 'platform-cli-err-'));
  const state = join(dir, 'state.json');
  const records = join(dir, 'records');
  mkdir(records);
  const data = makeRecords();
  writeFileSync(join(records, 'cohorts.json'), JSON.stringify(data.cohorts));
  writeFileSync(join(records, 'budgets.json'), JSON.stringify(data.budgets));
  writeFileSync(join(records, 'receipts.json'), JSON.stringify(data.receipts));
  try {
    const runFail = (args) => {
      try {
        execFileSync(process.execPath, [join(__dirname, 'cli.cjs'), ...args], { encoding: 'utf8' });
        return null;
      } catch (error) {
        return JSON.parse(error.stderr || '{}');
      }
    };
    const base = ['--directory', records, '--state', state];
    const err = runFail([...base, 'query', '--project', 'project-2', '--receipt', 'ghost']);
    assert.equal(err.error, 'NOT_FOUND');
  } finally {
    rmSync(dir, { recursive: true });
  }
});

/* ------------------------- 辅助函数 ------------------------- */

function richBudgets(projectAllows) {
  const policy = makeRecords().budgets[0];
  return [
    policy,
    { id: 'all', remaining: 1000, public_size: 6 },
    { id: 'north', remaining: 1000, public_size: 4 },
    { id: 'trial', remaining: 1000, public_size: 4 },
    ...Object.entries(projectAllows).map(([id, allowed]) => ({
      id, allowed, purpose: id === 'project-1' ? 'review' : 'reproduce',
    })),
  ];
}

function scope(id) {
  return platform.scopeBalances().find((item) => item.id === id);
}

function mkdir(path) {
  require('node:fs').mkdirSync(path, { recursive: true });
}
