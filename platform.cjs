'use strict';

const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

/* ------------------------------------------------------------------ */
/* 随机源与噪声：本地验证可替换测试随机源，默认使用平台约定的 Laplace   */
/* ------------------------------------------------------------------ */

function createSeededRng(seed) {
  let a = (Number(seed) >>> 0) || 0x9e3779b9;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function laplaceSample(rng, scale) {
  let u = rng();
  if (!(u > 0)) u = Number.MIN_VALUE;
  if (!(u < 1)) u = 1 - Number.EPSILON;
  const centered = u - 0.5;
  return -scale * Math.sign(centered) * Math.log(1 - 2 * Math.abs(centered));
}

/* 标准 Laplace 计数机制：敏感度 1，epsilon=cost/unit，取最近整数，负数截为零 */
function computeNoisyCount(trueCount, policy, rng) {
  const epsilon = policy.cost / policy.unit;
  const scale = 1 / epsilon;
  const raw = trueCount + laplaceSample(rng, scale);
  const rounded = Math.round(raw);
  return Math.max(policy.lower_floor, rounded);
}

/* ------------------------------------------------------------------ */
/* 公开条件规范化：值顺序、重复值、省略全量字段都按同一条件理解         */
/* ------------------------------------------------------------------ */

function canonicalFilter(input, policy) {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw error('INVALID_FILTER', '筛选条件必须是字段到取值集合的对象');
  }
  const collected = {};
  for (const field of Object.keys(input)) {
    if (!policy.predicate_fields.includes(field)) {
      throw error('INVALID_FILTER', `不支持的筛选字段：${field}`);
    }
    const values = input[field];
    if (!Array.isArray(values) || values.length === 0) {
      throw error('INVALID_FILTER', `字段 ${field} 必须是非空取值集合`);
    }
    const allowed = policy.eligible_values[field];
    const set = new Set();
    for (const value of values) {
      if (typeof value !== 'string' || !allowed.includes(value)) {
        throw error('INVALID_FILTER', `字段 ${field} 含有目录允许值之外的取值`);
      }
      set.add(value);
    }
    collected[field] = set;
  }
  const ordered = {};
  for (const field of policy.predicate_fields) {
    const set = collected[field];
    if (!set) continue;
    const full = [...set].sort();
    const allowedValues = [...policy.eligible_values[field]].sort();
    // 写全全部允许值与省略该字段是同一公开条件
    if (full.length === allowedValues.length &&
        full.every((v, i) => v === allowedValues[i])) continue;
    ordered[field] = full;
  }
  return ordered;
}

function filterKeyOf(canonical) {
  return JSON.stringify(canonical);
}

function error(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function uniqueIndex(records, label) {
  const map = new Map();
  for (const record of records) {
    if (typeof record?.id !== 'string' || !record.id) {
      throw error('BAD_RECORD', `${label} 存在缺少编号的记录`);
    }
    if (map.has(record.id)) throw error('BAD_RECORD', `${label} 编号重复：${record.id}`);
    map.set(record.id, record);
  }
  return map;
}

/* ------------------------------------------------------------------ */
/* 平台核心：提交、领取、查询、范围更正、结果核对                       */
/* ------------------------------------------------------------------ */

class Platform {
  #lock = Promise.resolve();

  constructor(options = {}) {
    this.rng = options.rng ?? Math.random;
    this.clock = options.clock ?? (() => 0);
    this.newReceiptId = options.newReceiptId ?? (() => randomBytes(12).toString('hex'));

    this.policy = null;
    this.memberAttr = new Map();
    this.cohortVersions = new Map(); // cohortId -> [{cohort, version, effective, protection, members(Set)}]
    this.scopes = new Map();         // scopeId -> {id, remaining, publicSize}
    this.projects = new Map();       // projectId -> {id, allowed:[], purpose}
    this.accessEvents = new Map();   // projectId -> [{effective, remove:[cohortIds]}]
    this.shares = [];                // [{id, projects:[], cohorts:[]}]
    this.receipts = new Map();       // receiptId -> internal receipt
    this.notices = [];               // 更正目录来件（含资料中的原编号）
  }

  static fromRecords(records, options = {}) {
    const platform = new Platform(options);
    platform.#load(records);
    return platform;
  }

  static fromDirectory(directory, options = {}) {
    const read = (name) => JSON.parse(readFileSync(join(directory, `${name}.json`), 'utf8'));
    return Platform.fromRecords({
      cohorts: read('cohorts'),
      budgets: read('budgets'),
      receipts: read('receipts'),
    }, options);
  }

  #load(records) {
    const cohortRecords = uniqueIndex(records.cohorts ?? [], 'cohorts');
    const budgetRecords = uniqueIndex(records.budgets ?? [], 'budgets');
    const receiptRecords = uniqueIndex(records.receipts ?? [], 'receipts');

    for (const entry of cohortRecords.values()) {
      if (entry.id === 'members' || Array.isArray(entry.rows)) {
        for (const row of entry.rows) {
          this.memberAttr.set(row.member, { ...row });
        }
        continue;
      }
      this.cohortVersions.set(entry.id, [{
        cohort: entry.id,
        version: entry.version,
        effective: -Infinity,
        protection: [...entry.protection],
        members: new Set(entry.members),
      }]);
    }

    for (const entry of budgetRecords.values()) {
      if (entry.id === 'policy') {
        this.policy = { ...entry };
      } else if (entry.type === 'share') {
        this.shares.push({ id: entry.id, projects: [...entry.projects], cohorts: [...entry.cohorts] });
      } else if (Number.isInteger(entry.remaining)) {
        this.scopes.set(entry.id, {
          id: entry.id,
          remaining: entry.remaining,
          publicSize: entry.public_size,
        });
      } else if (Array.isArray(entry.allowed)) {
        this.projects.set(entry.id, {
          id: entry.id,
          allowed: [...entry.allowed],
          purpose: entry.purpose,
        });
        this.accessEvents.set(entry.id, []);
      } else {
        throw error('BAD_RECORD', `budgets 中无法识别的记录：${entry.id}`);
      }
    }
    if (!this.policy) throw error('BAD_RECORD', 'budgets 缺少 policy 噪声契约');

    // 历史交付先登记，更正按生效分钟排序后登记
    const corrections = [];
    for (const entry of receiptRecords.values()) {
      if (entry.result !== undefined) {
        this.receipts.set(entry.id, {
          id: entry.id,
          project: entry.project,
          cohort: entry.cohort,
          version: entry.version,
          filter: entry.filter ?? null,
          filterKey: entry.filter ? filterKeyOf(entry.filter) : null,
          status: 'delivered',
          trueCount: entry.true_count ?? null,
          result: entry.result,
          epsilon: null,
          scale: null,
          cost: null,
          charged: [],
          submittedAt: entry.settled_at ?? null,
          settledAt: entry.settled_at ?? null,
          releasedAt: null,
          releaseReason: null,
          immutable: true,
        });
      } else {
        corrections.push(entry);
      }
    }
    corrections.sort((a, b) => a.effective - b.effective);
    for (const entry of corrections) {
      if (entry.cohort) {
        this.#registerCohortVersion(entry.cohort, entry.version, entry.effective, entry.remove ?? []);
      } else if (entry.project) {
        this.#registerAccessRemoval(entry.project, entry.effective, entry.remove ?? []);
      } else {
        throw error('BAD_RECORD', `receipts 中无法识别的更正：${entry.id}`);
      }
      this.notices.push({ ...entry });
    }
  }

  #registerCohortVersion(cohortId, version, effective, remove) {
    const versions = this.cohortVersions.get(cohortId);
    if (!versions) throw error('UNKNOWN_COHORT', `目录没有队列：${cohortId}`);
    const latest = versions[versions.length - 1];
    if (!(version > latest.version)) {
      throw error('CORRECTION', `更正版本必须高于当前版本 ${latest.version}`);
    }
    const members = new Set(latest.members);
    for (const memberId of remove) {
      if (!members.delete(memberId)) {
        throw error('CORRECTION', `成员 ${memberId} 不在队列 ${cohortId} 的当前版本中`);
      }
    }
    versions.push({
      cohort: cohortId,
      version,
      effective,
      protection: [...latest.protection],
      members,
    });
  }

  #registerAccessRemoval(projectId, effective, remove) {
    if (!this.projects.has(projectId)) throw error('UNAUTHORIZED', `没有项目：${projectId}`);
    const events = this.accessEvents.get(projectId);
    for (const cohortId of remove) {
      if (!this.cohortVersions.has(cohortId)) {
        throw error('CORRECTION', `项目 ${projectId} 未登记队列：${cohortId}`);
      }
    }
    events.push({ effective, remove: [...remove] });
    events.sort((a, b) => a.effective - b.effective);
  }

  #run(task) {
    const run = this.#lock.then(task, task);
    this.#lock = run.then(() => undefined, () => undefined);
    return run;
  }

  #resolveCohort(cohortId, now) {
    const versions = this.cohortVersions.get(cohortId);
    if (!versions) throw error('UNKNOWN_COHORT', `目录没有队列：${cohortId}`);
    let current = versions[0];
    for (const version of versions) {
      if (version.effective <= now) current = version;
    }
    return current;
  }

  #allowedAt(projectId, now) {
    const project = this.projects.get(projectId);
    if (!project) throw error('UNAUTHORIZED', `没有项目：${projectId}`);
    const allowed = new Set(project.allowed);
    for (const event of this.accessEvents.get(projectId) ?? []) {
      if (event.effective <= now) {
        for (const cohortId of event.remove) allowed.delete(cohortId);
      }
    }
    return allowed;
  }

  #matches(memberId, canonical) {
    const attr = this.memberAttr.get(memberId) ?? {};
    for (const [field, values] of Object.entries(canonical)) {
      if (!values.includes(attr[field])) return false;
    }
    return true;
  }

  /* 惰性对账：更正生效后，尚未公开的占用解除并退费；已交付结果保持不可变 */
  #reconcile(now) {
    for (const receipt of this.receipts.values()) {
      if (receipt.status !== 'pending') continue;
      const current = this.#resolveCohort(receipt.cohort, now);
      // 仅释放基于旧版本的占用；与当前版本一致的新签收保持有效
      if (receipt.version < current.version) {
        this.#release(receipt, now, 'cohort-correction');
        continue;
      }
      if (!this.#allowedAt(receipt.project, now).has(receipt.cohort)) {
        this.#release(receipt, now, 'access-removed');
      }
    }
  }

  #release(receipt, now, reason) {
    for (const charge of receipt.charged) {
      const scope = this.scopes.get(charge.scope);
      scope.remaining += charge.cost;
    }
    receipt.status = 'released';
    receipt.releasedAt = now;
    receipt.releaseReason = reason;
  }

  #statKey(receipt) {
    return `${receipt.project}|${receipt.cohort}|v${receipt.version}|${receipt.filterKey}`;
  }

  /* ---------------- 分析者入口：提交 ---------------- */

  async submit(request) {
    return this.#run(() => this.#submit(request));
  }

  #submit(request) {
    const now = this.clock();
    this.#reconcile(now);

    const { project: projectId, purpose, cohort: cohortId } = request;
    const project = this.projects.get(projectId);
    if (!project) throw error('UNAUTHORIZED', `项目 ${projectId} 无目录授权`);
    if (purpose !== project.purpose) {
      throw error('PURPOSE', '课题用途与目录声明不一致');
    }
    if (!this.#allowedAt(projectId, now).has(cohortId)) {
      throw error('UNAUTHORIZED', `项目 ${projectId} 当前无权使用该队列范围`);
    }
    const cohort = this.#resolveCohort(cohortId, now);
    const canonical = canonicalFilter(request.filter ?? null, this.policy);
    const filterKey = filterKeyOf(canonical);
    const statKey = `${projectId}|${cohortId}|v${cohort.version}|${filterKey}`;

    // 合法并发或重试：同一次统计定义只确认一次，额度只花一份
    for (const existing of this.receipts.values()) {
      if (existing.status === 'released') continue;
      if (this.#statKey(existing) === statKey) {
        return this.#viewFor(existing, projectId, now);
      }
    }

    // 保护范围可能交叠：门槛与额度对所有覆盖范围一起核对
    const charges = [];
    for (const scopeId of cohort.protection) {
      const scope = this.scopes.get(scopeId);
      if (!scope) throw error('BAD_RECORD', `保护范围未登记额度：${scopeId}`);
      if (scope.publicSize < this.policy.public_min_scope) {
        throw error('SCOPE_FLOOR', `保护范围 ${scopeId} 的公开人数低于小组门槛`);
      }
    }
    for (const scopeId of cohort.protection) {
      const scope = this.scopes.get(scopeId);
      if (scope.remaining < this.policy.cost) {
        throw error('BUDGET', `保护范围 ${scopeId} 的累计披露额度不足`);
      }
      charges.push({ scope: scopeId, cost: this.policy.cost });
    }
    // 全部通过后原子扣费，要么一起生效，要么没有正式结果
    for (const charge of charges) {
      this.scopes.get(charge.scope).remaining -= charge.cost;
    }

    let trueCount = 0;
    for (const memberId of cohort.members) {
      if (this.#matches(memberId, canonical)) trueCount += 1;
    }
    const result = computeNoisyCount(trueCount, this.policy, this.rng);

    const receipt = {
      id: this.newReceiptId(),
      project: projectId,
      cohort: cohortId,
      version: cohort.version,
      filter: canonical,
      filterKey,
      status: 'pending',
      trueCount,
      result,
      epsilon: this.policy.cost / this.policy.unit,
      scale: this.policy.unit / this.policy.cost,
      cost: this.policy.cost,
      charged: charges,
      submittedAt: now,
      settledAt: null,
      releasedAt: null,
      releaseReason: null,
      immutable: false,
    };
    this.receipts.set(receipt.id, receipt);
    return this.#viewFor(receipt, projectId, now);
  }

  /* ---------------- 分析者入口：领取 ---------------- */

  async claim(request) {
    return this.#run(() => this.#claim(request));
  }

  #claim(request) {
    const now = this.clock();
    this.#reconcile(now);
    const receipt = this.#requireViewable(request.receipt, request.project);

    if (receipt.status === 'released') {
      throw error('RELEASED', '该签收已解除占用，没有正式结果');
    }
    if (receipt.status === 'pending') {
      if (!this.#allowedAt(receipt.project, now).has(receipt.cohort)) {
        this.#release(receipt, now, 'access-removed');
        throw error('RELEASED', '该签收已解除占用，没有正式结果');
      }
      receipt.status = 'delivered';
      receipt.settledAt = now;
    }
    return this.#viewFor(receipt, request.project, now);
  }

  /* ---------------- 分析者入口：查询 ---------------- */

  async query(request) {
    return this.#run(() => this.#query(request));
  }

  #query(request) {
    const now = this.clock();
    this.#reconcile(now);
    const receipt = this.#requireViewable(request.receipt, request.project);
    return this.#viewFor(receipt, request.project, now);
  }

  #requireViewable(receiptId, projectId) {
    const receipt = this.receipts.get(receiptId);
    // 不向无权方暴露签收是否存在，失败回报不能用于识别个人
    if (!receipt || !this.#canView(receipt, projectId)) {
      throw error('NOT_FOUND', '找不到该签收或当前项目无权访问');
    }
    return receipt;
  }

  #canView(receipt, projectId) {
    if (receipt.project === projectId) return true;
    return this.shares.some((share) =>
      share.cohorts.includes(receipt.cohort) &&
      share.projects.includes(receipt.project) &&
      share.projects.includes(projectId));
  }

  #viewFor(receipt, projectId, now) {
    const view = {
      receipt: receipt.id,
      project: receipt.project,
      cohort: receipt.cohort,
      version: receipt.version,
      filter: receipt.filter,
      status: receipt.status,
      submittedAt: receipt.submittedAt,
      settledAt: receipt.settledAt,
    };
    if (receipt.status === 'released') {
      view.releasedAt = receipt.releasedAt;
      view.releaseReason = receipt.releaseReason;
      return view;
    }
    const mayReadValue = receipt.status === 'delivered' &&
      this.#allowedAt(projectId, now).has(receipt.cohort);
    if (mayReadValue) {
      view.result = receipt.result;
    } else if (receipt.status === 'delivered') {
      // 已交付结果按原定义留存，但查看权被更正后不再向当前项目给出数值
      view.withheld = true;
    }
    return view;
  }

  /* ---------------- 管理者入口：范围更正 ---------------- */

  async correctCohort(command) {
    return this.#run(() => {
      const now = this.clock();
      this.#reconcile(now);
      this.#registerCohortVersion(command.cohort, command.version, command.effective, command.remove ?? []);
      const notice = {
        id: command.id ?? this.newReceiptId(),
        cohort: command.cohort,
        version: command.version,
        remove: [...(command.remove ?? [])],
        effective: command.effective,
      };
      this.notices.push(notice);
      this.#reconcile(now);
      return { ...notice };
    });
  }

  async revokeAccess(command) {
    return this.#run(() => {
      const now = this.clock();
      this.#reconcile(now);
      this.#registerAccessRemoval(command.project, command.effective, command.remove ?? []);
      const notice = {
        id: command.id ?? this.newReceiptId(),
        project: command.project,
        remove: [...(command.remove ?? [])],
        effective: command.effective,
      };
      this.notices.push(notice);
      this.#reconcile(now);
      return { ...notice };
    });
  }

  /* ---------------- 管理者入口：结果核对 ---------------- */

  async verifyReceipt(command) {
    return this.#run(() => {
      const now = this.clock();
      this.#reconcile(now);
      const receipt = this.receipts.get(command.receipt);
      if (!receipt) throw error('NOT_FOUND', '找不到该签收');
      return {
        receipt: receipt.id,
        project: receipt.project,
        cohort: receipt.cohort,
        version: receipt.version,
        filter: receipt.filter,
        status: receipt.status,
        trueCount: receipt.trueCount,
        result: receipt.result,
        epsilon: receipt.epsilon,
        scale: receipt.scale,
        cost: receipt.cost,
        charged: receipt.charged.map((charge) => ({ ...charge })),
        submittedAt: receipt.submittedAt,
        settledAt: receipt.settledAt,
        releasedAt: receipt.releasedAt,
        releaseReason: receipt.releaseReason,
        immutable: receipt.immutable,
      };
    });
  }

  scopeBalances() {
    return [...this.scopes.values()].map((scope) => ({
      id: scope.id,
      remaining: scope.remaining,
      publicSize: scope.publicSize,
    }));
  }

  listNotices() {
    return this.notices.map((notice) => ({ ...notice }));
  }

  /* ---------------- 持久化：支撑客户端断开后的恢复 ---------------- */

  toJSON() {
    return {
      format: 'platform-state/v1',
      policy: { ...this.policy },
      memberAttr: [...this.memberAttr.entries()].map(([member, attr]) => ({ ...attr, member })),
      cohortVersions: [...this.cohortVersions.entries()].map(([cohort, versions]) =>
        versions.map((version) => ({
          cohort,
          version: version.version,
          effective: version.effective,
          protection: [...version.protection],
          members: [...version.members],
        }))).flat(),
      scopes: this.scopeBalances(),
      projects: [...this.projects.values()].map((project) => ({ ...project })),
      accessEvents: [...this.accessEvents.entries()].map(([project, events]) =>
        events.map((event) => ({ project, effective: event.effective, remove: [...event.remove] }))).flat(),
      shares: this.shares.map((share) => ({ ...share })),
      receipts: [...this.receipts.values()].map((receipt) => ({
        ...receipt,
        filter: receipt.filter,
        charged: receipt.charged.map((charge) => ({ ...charge })),
      })),
      notices: this.notices.map((notice) => ({ ...notice })),
    };
  }

  static fromJSON(state, options = {}) {
    const platform = new Platform(options);
    platform.policy = { ...state.policy };
    for (const row of state.memberAttr) {
      platform.memberAttr.set(row.member, { ...row });
    }
    for (const version of state.cohortVersions) {
      const list = platform.cohortVersions.get(version.cohort) ?? [];
      list.push({ ...version, members: new Set(version.members) });
      platform.cohortVersions.set(version.cohort, list);
    }
    for (const list of platform.cohortVersions.values()) {
      list.sort((a, b) => a.version - b.version);
    }
    for (const scope of state.scopes) {
      platform.scopes.set(scope.id, { ...scope });
    }
    for (const project of state.projects) {
      platform.projects.set(project.id, { ...project });
      platform.accessEvents.set(project.id, []);
    }
    for (const event of state.accessEvents) {
      platform.accessEvents.get(event.project).push({ effective: event.effective, remove: [...event.remove] });
    }
    for (const list of platform.accessEvents.values()) {
      list.sort((a, b) => a.effective - b.effective);
    }
    platform.shares = state.shares.map((share) => ({ ...share }));
    for (const receipt of state.receipts) {
      platform.receipts.set(receipt.id, {
        ...receipt,
        charged: receipt.charged.map((charge) => ({ ...charge })),
      });
    }
    platform.notices = state.notices.map((notice) => ({ ...notice }));
    return platform;
  }
}

module.exports = {
  Platform,
  createSeededRng,
  laplaceSample,
  computeNoisyCount,
  canonicalFilter,
  filterKeyOf,
  PlatformError: error,
};
