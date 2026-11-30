# 共享队列统计的隐私预算与结果签收

本地资料供登记核对使用。姓名、机构、设备、工作负载与证据引用均为合成代号。每份 JSON 为对象数组，`id` 在对应文件内唯一。时间用相对分钟表示。资格到期分钟不计入有效时段，记录时间和实际发生时间按各自字段读取。

- `cohorts.json` 存放队列版本、公开保护组与交叠成员。
- `budgets.json` 存放项目用途、保护组额度与噪声契约。
- `receipts.json` 存放已交付的统计及更正目录来件。

各来源如何对应见 [资料约定](资料约定.md)。

使用 Node.js 22.23.4，无需安装第三方依赖。在项目目录运行：

```sh
npm test
npm run inventory
```

登记索引列出每份资料的原编号。通过 `npm run inventory -- --source <来源名>` 只查看指定资料，可用 `--directory` 指定另一份相同格式的资料目录。

## 有噪声队列统计平台

`platform.cjs` 在登记资料之上实现隐私预算与结果签收，`cli.cjs` 提供命令行入口。无第三方依赖，随机源与时钟均可替换，便于本地确定性验证。

### 分析者入口

计数请求只接受公开字段的筛选集合（字段间合取、同字段集合析取），不执行任意表达式。相同值顺序、重复值、写全允许值与省略字段都按同一公开条件处理，因此同一次披露只会产生一个噪声结果和一个签收。

```sh
# 提交：核对课题用途、数据版本、保护范围门槛与额度，原子预留并生成一次噪声
npm run platform -- --state ./.platform-state.json submit \
  --project project-1 --purpose review --cohort cohort-a \
  --filter '{"site":["north"],"cohort_group":["treatment"]}'

# 领取：客户端断开后凭同一签收恢复，重试拿到同一份已确定结果，不增加披露
npm run platform -- --state ./.platform-state.json claim \
  --project project-1 --receipt <签收编号>

# 查询：无权项目得到与“编号不存在”相同的失败回报，无法据此识别个人
npm run platform -- --state ./.platform-state.json query \
  --project project-1 --receipt <签收编号>
```

保护范围按目录声明覆盖整个队列，申请对所有交叠范围一起生效：任一范围额度不足或低于小组门槛，全部不扣费。重试或合法并发命中同一定义（项目、队列版本、规范化条件）时复用同一签收，同一份共享额度只花一次。

### 管理者入口

```sh
# 队列更正：必须用队列号和更高版本登记，生效后旧版本未领取占用解除并退费
npm run platform -- --state ./.platform-state.json correct-cohort \
  --cohort cohort-a --version 3 --effective 50 --remove '["a"]'

# 项目授权更正：生效后相关未领取占用解除，已交付结果留存审计
npm run platform -- --state ./.platform-state.json revoke-access \
  --project project-1 --effective 60 --remove '["cohort-b"]'

# 结果核对：按原定义查验，已交付签收的数值不随新版重算
npm run platform -- --state ./.platform-state.json verify --receipt <签收编号>

npm run platform -- --state ./.platform-state.json balances
npm run platform -- --state ./.platform-state.json notices
```

### 噪声契约与测试随机源

按 `budgets.json` 的 policy 执行标准 Laplace 计数机制：敏感度 1，`epsilon=cost/unit`，取最近整数，负数截为 `lower_floor`。默认使用平台随机源；本地验证可传 `--seed <整数>` 得到可复现噪声，或在 `Platform.fromRecords(records, { rng, clock })` 注入任意随机源与相对分钟时钟。`--now <分钟>` 指定当前时间，用于复演更正生效时刻。

状态文件默认写在资料目录旁的 `.platform-state.json`（已在 `.gitignore` 忽略），可用 `--state` 改到其他位置；写入采用临时文件原子改名。
