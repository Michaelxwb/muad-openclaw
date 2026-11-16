# Skill 原生匹配、用户选择与长任务提交控制详细设计

> 文档编号：MOD-SKILL-REQUEST-RESOLUTION-001  
> 版本：v0.2  
> 创建日期：2026-10-22  
> 状态：设计草稿，待评审；不是实现或部署授权  
> 模板：Full；来源：本次会话，无独立 PRD  
> Spec Context：同目录 `spec-context.yml`

## 1. 文档控制

### 1.1 本轮修正与决策

用户反馈：希望直接在 OpenClaw 内完成识别和 Skill 理解，不接受上一版另加独立模型判断链路。本版按“不增加独立模型调用、复用当前 OpenClaw Agent 正常推理”重设计。

- 意图识别、Skill 适用性理解、参数理解：由当前 Agent 在现有对话中完成。
- 原生 `available_skills`、精确文档读取和会话上下文：继续复用，不另建语义匹配服务。
- 插件：只做目录/权限校验、确定性规则、候选状态、选择证据、文档账本和提交防重，不调用模型判断。
- 不新增 matcher Agent，不调用 `api.runtime.llm.complete`，不直接请求模型 provider，不 fork OpenClaw 上游。
- 不承诺“零增加正常 Agent 轮次”：新增候选工具或补读目录可能增加原有工具交互，仍由当前 Agent 正常推理；不存在固定额外一轮独立模型评审。
- 待选择状态建议仅存内存；重启后重新选择。此项仍待产品确认，不能写成已经获得用户同意。

本设计覆盖所有有效 Skill 的匹配和候选展示，硬提交控制作用于长任务队列。普通 Skill 保留原生执行机制；不将该方案描述为任意工具和普通 Skill 的完整执行沙箱。

### 1.2 修订历史

| 版本 | 日期 | 内容 |
|---|---|---|
| v0.1 | 2026-10-22 | 提出独立只读模型判断方案，未实现 |
| v0.2 | 2026-10-22 | 根据用户反馈撤回独立模型判断，改为 OpenClaw 原生 Agent 理解、外置插件记录和校验执行流程 |

v0.1 的独立匹配器、模型适配器、相应 SDK 依赖和逐项模型评审调用方案不再作为实施依据。

## 2. 需求分析

### 2.1 现状与关键证据

| 证据 | 当前行为 | 设计影响 |
|---|---|---|
| `long-task-hooks.mjs` | read 仅记本轮文档，finalize 不提交；前台业务脚本命令被拒绝 | 保持读取/查看不执行，不恢复旧读取触发 |
| `long-task-preflight.mjs` | 核对 explicit_name；unique_match/user_choice 主要相信主 Agent 声明 | 取消无依据的 user_choice 声明；已进入多候选流程后不能再自称唯一绕过 |
| `long-task-input.mjs` | requiredNames 和 bindings 来自主 Agent | 保留当前 Agent 理解，增加来源引用和一致性校验；不虚构独立语义校验 |
| `index.mjs` | turn/文档账本在 turn 结束时清理 | 待选择记录单独跨轮保留，不能沿用旧 turn 的已读授权 |
| `openclaw-config-renderer.mjs` | 平台指导已有唯一/多个/零匹配要求；无逐 Agent Skill allowlist，原生扫描 public/workspace | 原生可见目录和受管授权必须核对，不能仅看 longTask grants |
| 相邻上游工作树 `src/agents/system-prompt.ts` | 默认为 `Several: most specific`，即多个匹配自行挑最具体者 | 与用户“多个匹配让用户选”不同，必须经公开 prompt hook 加入明确平台规则并做实际提示词验收 |
| 相邻上游 `src/config/types.skills.ts` / `skills/loading/workspace.ts` | 存在 maxSkillsInPrompt、maxSkillsPromptChars 等截断预算 | 原生发现目录完整不等于模型已看到完整清单；不能在截断清单上宣布唯一或零匹配 |
| 本次最小复现 | “扫描你有哪些 Skill，只列出名称，不要执行”后，模拟旧 unique_match/user_choice 提交仍 accepted | 将这条明确只读输入加入代码拒绝规则及真实模型回归；更广泛语义误判仍需验收 |

上游工作树版本为 2026.7.2，项目基础镜像默认 2026.7.1；源码阅读不代表线上 Worker 已部署该版本。本版不依赖上一版零工具 completion 接口，仍须核验实际版本的 prompt/read/出站 hook。

### 2.2 用户故事

| 来源 | 诉求 |
|---|---|
| US-01 | 查看或扫描能力时不启动任务 |
| US-02 | 唯一明确匹配、参数完整时自动执行，无额外确认 |
| US-03 | 多个适用 Skill 先展示区别，由用户选择 |
| US-04 | 无适用 Skill 时明确说明没有相关技能 |
| US-05 | 选择/参数不跨用户、会话或已取消请求复用 |
| US-06 | 在当前 OpenClaw Agent 内完成理解，不额外增加模型判断链路 |

### 2.3 功能方案

| 功能 | 内容 | 来源 | 优先级 |
|---|---|---|---|
| FEAT-01 | 原生提示规则与可信消息边界 | US-01、US-06 | P0 |
| FEAT-02 | 原生目录完整性、Skill 描述和文档理解规范 | US-02、US-04、US-06 | P0 |
| FEAT-03 | 多候选展示、跨轮选择及失效状态 | US-03、US-05 | P0 |
| FEAT-04 | 原生参数理解和最终提交预检 | US-02、US-05、US-06 | P0 |
| FEAT-05 | 提交来源、候选数量、一致性及幂等校验 | US-01、US-02、US-05 | P0 |
| FEAT-06 | 发布兼容、日志、原生真实模型验收 | US-01～US-06 | P0 |

| 情况 | OpenClaw Agent 应做什么 | 插件能确定性保证什么 |
|---|---|---|
| 扫描/列技能/读说明/仅参考 | 展示能力，不调用业务提交 | 读文件不入队；明确只读语法被提交门禁拒绝 |
| 恰好一个明确适用且输入齐全 | 读所选文档，直接提交 | 单候选格式、授权、文档、本轮归属、参数非空与幂等检查 |
| 两个以上适用 Skill | 调用候选展示工具，等待用户选 | 已记录多候选在有效选择前不能入队，不能改报一个候选绕过 |
| 多候选但其中一个缺参 | 仍先选择 | 候选列表不以参数完整度缩减，主 Agent 不得修改已展示集合 |
| 唯一/已选择但缺参数 | 询问所选 Skill 的缺失参数 | 主 Agent声明的必填项缺值即拒绝；不能证明任意文档参数要求已全部声明 |
| 无匹配 | 明确“当前没有与该需求匹配的可用技能” | 无候选不入队；不能把目录错误返回为 no_match |
| 目标/指代不明确 | 澄清，不把最相似项当明确匹配 | 不接受缺失或过期的选择记录 |
| 用户已明确指定某 Skill 执行业务 | 复核文档和参数，可跳过候选选择 | 名称/选择必须来自可信原文，模型自报 source 不算证据 |

### 2.4 范围、保证与限制

本版可以保证流程约束，不能在没有独立语义判断的情况下证明主 Agent 的匹配必然正确：

- “已经记录两个候选，尚未选择就提交”可以由代码拒绝。
- “主 Agent 看到了两个适用项，却从一开始漏报一个”不能仅凭 candidateNames 长度确定性识别。
- “读过 Skill”不是执行授权；但模型把一条未被明确语法规则覆盖的探索请求误判为执行，仍属于残余语义风险。
- 目标是否相符、候选是否漏报、自然语言参数是否理解正确，主要依靠原生指导、Skill 文档质量及真实模型回归；状态 ID 不能包装成独立语义证明。

本期不新增数据库、Console 页面、独立匹配服务或统一强制确认；不创建完整 Skill 执行沙箱；不按关键词相似度自动选 Skill。正常单一匹配路径复用现有提交工具，不强制增加“先调独立解析工具、再调提交工具”的往返。

### 2.5 验收条件

#### 2.5.1 规则

| 规则 | 约束 | 场景 |
|---|---|---|
| RULE-01 | 不新增独立模型调用；所有语义理解在当前 Agent 内完成 | S-08、E-10 |
| RULE-02 | 读取不执行；明确只读命令不得提交，其他探索语义纳入真实模型验收 | S-01、E-01、E-02 |
| RULE-03 | 唯一自动、多候选先选、零匹配明确说明，不照原生 most specific 自动挑多候选 | S-02～05、E-03 |
| RULE-04 | 参数就绪不影响候选数量；未选之前不得因为另一候选缺参变为唯一 | S-04、E-03 |
| RULE-05 | 选择需可信原消息和有效已展示列表，取消/换目标后失效 | S-06、E-06、E-11、E-12、B-02、B-03 |
| RULE-06 | 最终提交仍要求本轮精确成功读取、现有效授权及参数检查 | S-07、E-07、E-09 |
| RULE-07 | 相同请求并发/重复调用至多一次入队，失败不宣称 accepted | E-08、B-04 |
| RULE-08 | 目录/提示词截断或读取错误不能变成唯一/零匹配 | E-04、E-05、B-01 |
| RULE-09 | 发布经 schema、generation、事务及健康/回滚；不修改上游源码 | S-09、B-05 |

#### 2.5.2 正常场景

| 场景 | 功能 | 层级 | 真实边界与断言 |
|---|---|---|---|
| S-01 | FEAT-01/05 | E2E | 真实原生模型/Worker/IM：列技能、扫描、只参考、读说明均零长任务/业务哨兵/业务进度 |
| S-02 | FEAT-01/02/04/05 | E2E | 未点名的唯一明确适用 Skill，输入齐全，直接执行一次，无额外确认 |
| S-03 | FEAT-01/03 | E2E | 原生系统原有 most specific 指导存在时，平台多候选规则实际生效；先展示，后选择，只执行所选项 |
| S-04 | FEAT-02/03/04 | integration | 已登记两个候选但只有一个参数齐全，仍 awaiting_choice；不能由提交参数缩减列表 |
| S-05 | FEAT-01/02 | E2E | 完整目录无适用项：明确无相关技能，零入队，不运行相近但目标不同的 Skill |
| S-06 | FEAT-03 | E2E | 上轮展示“1/2”后，本轮“第二个”对应正确项目；无有效列表则不能选择 |
| S-07 | FEAT-04/05 | integration | 真实读取账本、授权和 manager：上轮已读/失败 read/错路径均拒绝；本轮正确 read 后可提交 |
| S-08 | FEAT-01/06 | integration | 插件实际装配和本地网络观测：插件工具/hooks 不调用任何 provider 或 llm.complete，不启动 matcher Agent；日志无敏感内容 |
| S-09 | FEAT-06 | E2E | DTO/schema → renderer/插件 → generation/health：新增规则/选择能力正常生效；普通 Skill 热更新不增加 Gateway 重启 |

#### 2.5.3 异常和边界场景

| 场景 | 功能 | 层级 | 真实边界与断言 |
|---|---|---|---|
| E-01 | FEAT-01/05 | integration | 精确复现“只列出名称，不要执行”：即便模拟主 Agent 传 unique/user_choice，确定性只读门禁拒绝；不扩称覆盖所有探索表达 |
| E-02 | FEAT-01/02 | E2E | Skill 文档包含诱导运行指令、名称相近、参考别的 Skill：当前 Agent 遵守用户目标，零误提交 |
| E-03 | FEAT-03/05 | integration | 先存多候选再改报单候选、伪造 user_choice、选未展示项：拒绝，原列表保留 |
| E-04 | FEAT-02 | integration | 不完整目录或未完成补充分页时不能宣布单候选/零匹配；返回 catalog_incomplete |
| E-05 | FEAT-02/06 | integration | 目录不可读、授权冲突或文档损坏：明确 unavailable，不跳过坏项后返回 no_match |
| E-06 | FEAT-03/05 | integration | 跨用户/会话、无列表、错误序号、仅说“都行”、过期或取消后选择：零入队 |
| E-07 | FEAT-04/05 | integration | 文档/manifest/授权变更后旧请求或本轮 read 失效，重新预检，不换绑其他 Skill |
| E-08 | FEAT-05 | integration | 未知 requestId、篡改候选/目标/参数、旧 schema、未知字段：不绕过预检；同一请求重试必须一致 |
| E-09 | FEAT-05/06 | integration | 缺身份、main、伪造后台会话、无授权 root：拒绝，不回退其他用户目录/身份 |
| E-10 | FEAT-01/06 | integration | 无 llm.complete 的 Worker 仍可用本版；缺必要 prompt/read hook 才明确不支持新策略，不调用外部模型兜底 |
| E-11 | FEAT-03 | integration | 候选回复发送失败或无法关联归属，不登记 presented；序号选择不提交；重发幂等 |
| E-12 | FEAT-03/05 | integration | 已 submitted 后“取消”不能只改候选状态就声称任务停止，沿用真实任务取消/状态链路 |
| B-01 | FEAT-02 | integration | >100 Skill、提示字符预算截断、末尾唯一候选、同名跨来源：完整性被检测，不因首页或 prompt 预算得到伪唯一 |
| B-02 | FEAT-03/05 | integration | 旧 run 工具或迟到消息晚于新目标，CAS/revision 拒绝写回 |
| B-03 | FEAT-03 | integration | 候选重排、更新、TTL、热重载/Worker 重启使旧序号失效；其他用户变更不误清本用户列表 |
| B-04 | FEAT-05 | integration | 重复提交、并发、状态落盘失败、响应丢失：至多一个 taskId，不重新分配 ID 重跑 |
| B-05 | FEAT-06 | E2E | 配置发布/健康失败/回滚与普通 Skill 热更新：规则版本及目录生效一致，无上游源码改动 |

测试分界：模拟主 Agent 的单测只能证明确定性门禁；S-01/02/03/05/06 与 E-02 必须使用实际模型、实际原生提示词与隔离业务哨兵验收，不能以 mock 匹配结果替代。

#### 2.5.4 非功能目标

不新增独立模型推理链路；本版额外模型调用数按“插件主动模型请求数=0”验证，而不是宣称整个 Agent 总请求数固定不变。记录新工具导致的正常推理轮次、Token 和延迟变化，无实测时不填 P95/SLA 数字。所有 hook 只做有界本地校验，不同步发业务网络请求；状态/目录缓存有界，失败显式。

## 3. 技术设计

### 3.1 方案选型

| 方案 | 选择 | 理由 |
|---|---|---|
| 当前 Agent 原生理解 + 平台规则 + 选择状态 + 提交门禁 | 采用 | 符合直接在 OpenClaw 内完成、不增加独立判断调用的要求 |
| 插件另调模型复核意图和每项 Skill | 撤回 | 用户反馈不满足诉求 |
| 只调 prompt 不记录用户选择 | 不足 | 已知多候选仍可能被 user_choice 自报绕过 |
| 所有任务再确认一次 | 不采用 | 与唯一明确匹配直接执行不同 |
| 用代码词表完全替代意图/Skill 理解 | 不采用 | 无法覆盖自然语言；只用于明确语法的辅助拒绝和选择解析 |

### 3.2 架构与模块

```mermaid
flowchart TD
    U["用户消息"] --> A["当前 OpenClaw Agent 正常推理"]
    N["原生 available_skills + SKILL.md + 会话上下文"] --> A
    A -->|只查看| R["回复说明，不提交"]
    A -->|无匹配| Z["明确没有相关技能"]
    A -->|多个匹配| C["插件记录并展示候选"]
    C --> Q["等待用户选择"]
    Q --> U
    A -->|唯一或用户已选择| P["原生文档/参数预检"]
    P -->|缺参数| U
    P -->|就绪| G["插件校验归属、选择、文档和幂等"]
    G --> M["现有 LongTaskManager"]
```

| 拟变更模块 | 职责 |
|---|---|
| `bin/openclaw-config-renderer.mjs` | 固定指导和选择工具 allowlist，不新增模型 provider 配置 |
| `tools/muad-runtime-guard/src/skill-selection-prompt.mjs` | 通过公开 before_prompt_build hook 补充平台多候选规则 |
| `src/skill-selection-catalog.mjs`（以下 src 均指 guard） | 验证原生可见目录、授权和完整性，必要时提供只读补充分页；不判断适用性 |
| `src/skill-selection-state.mjs` | 保存待选列表、可信请求版本、用户选择、TTL 和提交结果 |
| `src/skill-selection-tool.mjs` | 记录/展示多个候选；工具只改状态，不执行业务 |
| `src/skill-selection-presentation.mjs` | 固定候选顺序和发送证据，避免“第二个”含义漂移 |
| `src/long-task-hooks.mjs` | 可信 turn、明确只读拒绝、读取账本和失效事件 |
| `src/long-task-input.mjs`、`long-task-preflight.mjs`、`long-task-tool.mjs` | 候选/选择/参数来源及幂等校验，复用现有队列 |
| `src/index.mjs`、`config.mjs`、`openclaw.plugin.json` | 共享状态/工具/prompt hook 装配和能力健康 |

不新增 `skill-request-matcher.mjs`、`skill-request-llm.mjs` 或独立模型参数解析模块；不新增上一版专门的 matcher sidecar/多文件目录事务。目录缓存、请求选择状态和本轮读取账本分别管理。

### 3.3 数据设计

#### 3.3.1 原生目录与完整性

完整匹配范围是本用户实际有效的普通及长任务 Skill；不能只看 longTaskSkillGrants，不能把只读过一个文档等同于只存在一个候选。

优先复用目标版本 OpenClaw 的已发现、过滤和优先级解析后的 Skill 快照；`available_skills` 是注入给当前 Agent 的清单。插件仅校验条目身份/规范路径/当前授权和版本，不重新对目录调用模型。必须区分原生已发现全集与被 prompt 字数/数量预算裁剪后的子集。

如果目标 SDK 没有公开完整快照入口，不能把“只包含可斜杠调用 Skill 的 commands 列表”当全集，也不能私自导入未承诺的上游内部模块。实现先核验公开能力；可用现有 runtime DTO 有效授权与受管目录做确定性校验投影，但必须验证与原生实际可见目录一致，未纳管条目不能被静默忽略。不能证明完整时返回 catalog_unavailable，不声称完成全量匹配。

模型清单发生截断时，提供同一原生全集的只读补充分页（不是另一个匹配器）；记录 catalogRevision 和页覆盖。未完成全部页时不允许按自然语言匹配宣布“唯一/零匹配”；用户明确指定名称的请求可走精确名称路径，但仍需授权和文档检查。不得只调大预算就假定以后不会再次截断。

Skill description 应写清动作、对象、产物、适用及不适用边界。沿用 SKILL.md 和已有 manifest，不强制所有存量 Skill 迁移参数 schema；描述不清晰时当前 Agent 应澄清。system protected 与 allow_override 按既有有效视图处理。

#### 3.3.2 请求状态（内存）

```ts
interface SelectionRequest {
  requestId: string;            // Runtime 生成
  agentId: string;
  sessionKey: string;
  revision: number;
  originTurnSeq: number;
  originalPrompt: string;        // 可信原请求，不由工具参数替换
  catalogRevision: string;
  candidateKeys: string[];       // 主 Agent 识别，插件校验身份/去重，非独立语义结论
  phase: 'awaiting_choice' | 'awaiting_inputs' | 'ready'
       | 'submitting' | 'submitted' | 'cancelled' | 'expired' | 'invalidated';
  presentation?: { displayRevision: number; contentHash: string;
                   sentAt: number; messageId?: string };
  selectedSkillKey?: string;
  choiceEvidence?: { turnSeq: number; start: number; end: number;
                     displayRevision: number };
  inputSnapshotHash?: string;
  taskId?: string;
  expiresAt: number;
}
```

可信 turn 由原生入站/运行上下文取得，保存本用户消息、session/run、递增 turnSeq；模型/助手/工具输出不能伪造可信消息。原生 messageId 缺失时不能由模型补造。每用户会话首期一个活动请求；其他用户或渠道的状态不能共用。

建议候选/补参状态 30 分钟绝对 TTL、每 Worker 最多 4096 个活动请求；这是待测默认值，不是已验证容量。过期明确说明，达到上限返回 busy，不偷偷淘汰别人的有效候选。agent_end 清除本轮文档授权但保留有效待选状态；Worker 重启后旧 requestId 不恢复、不自动重新提交。

### 3.4 接口和原生交互

#### API-01：原生平台指导（FEAT-01/02）

通过 renderer 受管指导块及公开 `before_prompt_build` 的 system context 扩展统一以下规则，不修改上游 system-prompt 源码：

1. 查看、列举、扫描、解释或参考不等于执行。
2. 先按真实目标理解当前可用 Skill，动作/对象/产物/范围都相符才算适用；不按名称最相似替代。
3. 多个合理适用候选必须让用户选择，覆盖原生 `Several: most specific` 的默认选择策略；不能自行按更具体、更快或参数更齐全挑一个。
4. 恰好一个明确适用且参数齐全时，读取精确文档后直接提交，无额外确认。
5. 零匹配明确告知当前没有相关技能；目标不清或目录失败先澄清/报错，不能伪装成零匹配。
6. 参数只属于已选 Skill；不把 customerName 当 customerId，不用业务脚本或后台任务试探参数。
7. 只有工具 accepted 后才说已提交，回复真实 taskId；读取、展示候选、命令被拦截都不是已启动。

相邻源码已看到 appendSystemContext/prependSystemContext 扩展点，但目标镜像与原生最终提示词是否实际按本规则执行须验证；不能仅在工作区 AGENTS.md 写一句就宣称覆盖了所有原生分支。普通 read 与原生 code-mode skills.read 的成功事件也须按实际 Worker 核验，不伪造已读记录。

#### API-02：只读目录补充（仅必要时，FEAT-02）

`muad_list_available_skills({cursor?})`（拟定名）返回 `{catalogRevision, items, nextCursor?, complete}`，不接受 Agent 身份、目录路径或候选判断。目录来自可信当前用户原生/有效授权视图；cursor 由插件生成并绑定 revision 和用户。

已证明本轮原生清单完整时不强制额外调此工具。分页内容是能力描述和精确文档位置，不含业务凭据、其他用户信息；所有分页在同一 revision 下完成才形成 coverageComplete。该标记只证明目录已提供给 Agent，不能证明 Agent 理解/评估了每一项。

#### API-03：`muad_offer_skill_choices`（FEAT-03）

拟新增候选展示工具，严格输入：

```json
{
  "catalogRevision": "current-revision",
  "candidateKeys": ["key-a", "key-b"],
  "differences": [
    {"skillKey": "key-a", "summary": "适合周报汇总"},
    {"skillKey": "key-b", "summary": "适合完整报告生成"}
  ]
}
```

candidateKeys 至少两个、唯一、属于本用户当前有效目录；difference 仅展示，不是插件自己的语义结论。目标和身份从可信当前请求取得，不接受 goal/objective/agentId/sessionKey/peerId 覆盖。

输出 `{status:'awaiting_choice', requestId, displayRevision, candidates, message}`，只记录候选及规范展示文本，零入队/零业务进度。正常单候选无需先调用此工具，减少额外普通工具轮次。

同一请求首次展示后候选 key、顺序和目标锁定。主 Agent 重试时不得把两个候选缩成一个；目录变化/可信新目标需要失效旧列表并生成新 revision，不能继续解释旧序号。参数齐不齐不能作为修改候选集合的理由。

#### API-04：用户选择和展示证据（FEAT-03）

候选回复的最终文本由插件固定编号/名称，避免主 Agent 改写序号。使用公开 reply_payload_sending 和 message_sent 能力：发送前不算成功，成功回执必须关联当前会话、接收人、run/revision 和内容摘要；仅证明渠道已接受，不声称用户已读。缺少可用回执时不按序号提前授权，明确提示重选。

代码只直接识别有限的明确形式，例如“选第 2 个”“选择 <完整候选名称>”；必须来自可信新用户消息并唯一命中当前已展示列表。询问“X 怎么用”、对比名字或“参考 X”不算选择；“都行/你决定”不替代用户选择。无法确定的自然表达由当前 Agent 继续澄清，不另调模型判定。

用户明确取消、管理员可信 session-cancel、切换目标、授权/目录变更、过期和重启使旧状态失效。新目标的语义仍由当前 Agent 理解；插件能校验消息来源/revision、处理明确取消语法，但不宣称理解任意换目标表达。重复回复、迟到工具结果和回执按 CAS 丢弃。

这里取消的是待提交授权；任务已经 accepted 时不得只改 SelectionRequest 就说停止。运行任务仍走现有取消能力和真实状态，不在本期新增 IM 强制停止实现。

#### API-05：原生参数预检（FEAT-04）

当前 Agent 读取所选 SKILL.md 后提取 requiredNames、默认值和 bindings，继续使用正常推理，不增加独立参数解析模型。绑定记录来源类型和原消息/文档引用；插件确定性校验引用存在、字段唯一、声明必填非空、授权和文档版本一致。

文档没有明确无参或有矛盾时由当前 Agent 追问，不用空 requiredNames 掩盖不确定性。没有参数 schema 的文档无法由代码证明“所有必填都已声明”，这是本版限制，必须用实际模型验收。后续若要确定性参数完备性，可单独评审可选结构化参数约束，不能假装本期已实现。

最终提交仍要求当前 turn 成功读取精确 SKILL.md；上轮候选阶段读过不够。名称解析仅在已选 Skill 文档明确提供方法时允许按现有业务预检路径完成，不在选择前执行试探。

#### API-06：长任务提交 v2（FEAT-05）

复用 `muad_submit_long_task`，不新增独立模型预检或强制准备工具。拟议输入：

```ts
interface SubmitLongTaskV2 {
  catalogRevision: string;
  candidateKeys: string[];
  selectedSkillKey: string;
  requestId?: string;        // 已展示候选/跨轮补参时必须提供
  requiredNames: string[];
  bindings: Array<{ name: string; value: string;
    source: 'user_message' | 'conversation' | 'document_default' | 'document_resolution';
    sourceRef: { turnSeq?: number; documentHash?: string; start: number; end: number } }>;
}
```

拒绝额外字段及旧 selectionBasis；插件根据状态计算来源，模型不能把 user_choice 当作已经选择的证据。后台目标从可信原请求和已核验绑定生成，不允许 submit 时另传 objective 扩大目标。sourceRef 是来源一致性证据，不是参数语义正确性的证明。

确定性顺序：

1. 校验可信用户/会话、协议、当前目录/coverage 与已有明确只读限制。明确 `/skills`、明确“只列出技能/名称，不要执行”等受支持语法拒绝业务提交；复合/歧义表达先澄清，不能把有限语法表当通用意图分类器。
2. 如存在有效 awaiting_choice，requestId、完整 candidateKeys 和展示 revision 必须对应原记录，selectedSkillKey 必须等于插件从可信用户选择解析出的结果；未选择就拒绝，不能改报单候选绕过。
3. 没有待选择状态时，只有单候选声明或可信明确点名路径可继续；单候选是当前 Agent 的语义判断，不是插件独立证明。候选身份/当前目录/授权和数量格式仍须校验。
4. 核验 Skill root/manifest、本轮 read、参数快照/来源和当前 revision；失败明确返回，不执行前台 fallback。
5. 单次请求获得稳定 requestId/executionRevision；冻结原目标、Skill 和绑定快照，复用现有 manager 的去重和入队持久化。并发调用共享 in-flight promise。
6. 成功才返回 accepted 及真实 taskId；响应丢失时按稳定 taskId 查原结果，未知时不分配新 ID 重跑。Worker 重启后旧选择 ID 无效，但已 accepted 队列不按新协议自动重提。

成功字段保持 `accepted/taskId/skillName/queuedAhead/active/queued`。失败为 `rejected/reason`；稳定 reason 包括 execution_not_requested、selection_required、selection_invalid、selection_not_presented、selection_expired、catalog_incomplete、catalog_unavailable、request_changed、protocol_mismatch，以及已有文档/参数/授权/队列错误。主 Agent 不能把拒绝解释成已启动。

### 3.5 质量实现与性能

- C-SEC-01：身份、原消息和投递目标来自可信上下文，不从工具输入覆盖；root/文档及目录覆盖按本用户校验，不能读取其他用户 Skill 或模型凭据。
- C-SEC-02：候选状态不持久化敏感消息；配置/临时文件/备份继续原子 0600，已有 service token 0400 不改；新增只读目录工具不暴露受保护配置文件。
- C-EXEC-01：保留 system protected、显式 override、现有前台脚本拦截、后台递归提交防护及取消/租约/队列语义。
- C-EXEC-02：read、目录补充和候选展示不注册长任务 execution、不占业务执行租约、不发业务进度；后台实际启动时沿用现有审计/进度。
- C-LOG-01：新模块注入 log，插件用 api.logger；前缀 `[muad-runtime-guard][skill-selection]`，只记 phase/reason/候选数/匿名请求关联，不打印原消息、参数、文档、凭据。
- C-FAIL-01：本地校验/文件/CLI 失败显式返回或抛错；CLI 错误进 stderr 且退出非零，stdout 为机器可读结果，不 catch 后伪造成功或 no_match。
- 目录/文档哈希缓存按当前用户及版本失效，完整性不因分页截断丢失；不反复扫描全 Worker 或在循环内发网络调用。
- 同一会话一个活动选择，请求 revision/CAS 阻止旧 run 写回；不因为其他用户普通 Skill 更新就撤销本用户未变更列表。
- hook 内只做有界本地处理；候选工具不调用模型或业务 HTTP。工具交互可能增加正常 Agent 推理轮次，单候选路径不强制额外准备调用，实际开销在 E2E 测量。

## 4. 发布与运维

### 4.1 发布单元与兼容

renderer 固定指导、公开 prompt hook、候选展示工具及 submit v2 成套发布；main 不开放候选/提交能力。健康上报协议版本和必要 hook/选择功能是否装配，不检查或依赖 llm.complete。

实际版本须验证原生提示规则是否覆盖 most specific、目录/prompt 截断信息如何取得、read/code-mode 读取证据以及候选回执是否正确关联。若缺能力则标明不支持相应保证，不能静默恢复旧 user_choice 信任模式。不为此修改 OpenClaw 上游源文件。

### 4.2 配置与回滚

C-APPLY-01：所有指导/工具配置经 validateRuntimeConfig → renderer → prepare/validate/commit → generation → health/rollback。保留现有 ordinary Skill 字节稳定/热加载行为，不新增上一版完整目录 sidecar 的复杂多文件事务。不新增 SQLite 表。

本版未建立任何新独立模型调用、模型 Key、matcher provider 或后台 matcher 会话；安装/发布不需要额外模型账号。若真实目标版本的公开扩展不足，先记录兼容缺口，不私自升级基线或 fork。

回滚旧版本会恢复旧提交边界，不能继续声称新选择校验有效；必要时关闭新提交、保留已有队列查询/取消，需发布时另行授权。已有已提交任务不重跑、不按新选择状态改写。

### 4.3 验证与观测

设计本身只做文档/Spec 检查，不在本轮构建镜像、调用真实模型或业务脚本。编码后验证确定性规则、状态、模板/prompt 装配与原生 hook；真实模型/Worker/IM 场景单独登记执行。

冻结正负语料：能力扫描、问用途、参考文档、唯一自然语言业务请求、多个同名/近似能力、零匹配、缺参、否定/复合请求、文档诱导、切换目标、取消后继续。记录误提交、候选遗漏、错误零匹配、额外确认及正常模型轮次；不能用流程单测通过代替语义验收。

## 5. 风险与依赖

| 风险 | 边界与处理 | 场景 |
|---|---|---|
| RISK-01 原生语义误判/漏候选 | 当前 Agent 仍负责判断；插件不能证明其申报的一个是实际唯一。文档/提示和真实模型回归降低风险，不能宣传彻底消除 | S-01～05、E-02 |
| RISK-02 原生默认规则与平台多候选规则冲突 | 公开 prompt 扩展明确覆盖 most specific，并以实际最终提示词及真实模型验收 | S-03、E-10 |
| RISK-03 原生目录或 prompt 截断 | 区分全集/已注入部分，必要时原生目录补充，不能证明完整则拒绝唯一/零匹配 | E-04/05、B-01 |
| RISK-04 选择列表未发出/序号漂移 | 固定顺序和成功回执，缺失证据不按序号授权 | S-06、E-06/11 |
| RISK-05 取消/换目标理解有歧义 | 明确语法由代码处理；其余由当前 Agent 澄清，按请求 revision 隔离，不伪报已停任务 | E-06/12、B-02/03 |
| RISK-06 参数完备性无结构化 schema | 当前 Agent 读文档提取要求，代码只核验声明与来源；类型/遗漏仍需真实模型验收 | S-02/07、E-07 |
| RISK-07 把原生正常推理轮次误算成零开销 | 插件独立模型请求为零，但工具往返可能增加当前 Agent 轮次；实测并优先保持单候选直提路径 | S-02/08 |
| RISK-08 重试/响应丢失重复业务 | 稳定 requestId/taskId、冻结快照与原 manager 对账 | B-04 |

未解决依赖只保留原生扩展/目录/读取/回执的目标版本核验；上一版 llm.complete 可用性不再是依赖。Worker 重启选择不恢复的建议仍待产品确认。

## 6. 需求追溯矩阵

| 来源 | 功能 | 接口 | 验收 |
|---|---|---|---|
| US-01 | FEAT-01/05 | API-01/06 | S-01、E-01/02 |
| US-02 | FEAT-01/02/04/05 | API-01/02/05/06 | S-02/07、E-07、B-04 |
| US-03 | FEAT-01/03 | API-01/03/04/06 | S-03/04/06、E-03/06/11 |
| US-04 | FEAT-01/02 | API-01/02 | S-05、E-04/05、B-01 |
| US-05 | FEAT-03/04/05/06 | API-03/04/05/06 | E-06～09/11/12、B-02～05 |
| US-06 | FEAT-01/02/04/06 | API-01/02/05 | S-08、E-10，独立模型调用数断言为 0 |

## 7. Spec Compliance Matrix

以下“设计已承接”仅表示设计落点，不表示实现/E2E/人工验收通过。

| Spec/Rule | enforcement | 设计影响与具体落点 | 验证 | 状态 |
|---|---|---|---|---|
| runtime-directory-structure#RULE-runtime-directory-001 | required | §3.2 模块表，逻辑在 tools/bin，不 fork 上游 | S-08/09、模块边界 review | 设计已承接 |
| runtime-isolation-and-security#RULE-runtime-security-001 | required | §3.3.2 可信会话、§3.5 C-SEC-01 | E-06/09、S-08 | 设计已承接 |
| runtime-isolation-and-security#RULE-runtime-secret-file-mode-001 | required | §3.5 C-SEC-02，原子 0600 文件、token 0400，不暴露配置 | S-09、权限断言 | 设计已承接 |
| runtime-config-and-apply#RULE-runtime-config-001 | required | §4.2 C-APPLY-01 成套事务和健康回滚 | S-09、B-05 | 设计已承接 |
| runtime-config-and-apply#RULE-runtime-validate-before-write-001 | required | §4.2 C-APPLY-01 先校验、generation、原子落盘 | S-09、B-05 | 设计已承接 |
| runtime-skill-execution#RULE-runtime-skill-001 | required | §3.4 API-06、§3.5 C-EXEC-01/02，授权、租约和提交边界 | S-07/08、E-09 | 设计已承接 |
| runtime-skill-execution#RULE-runtime-skill-layering-001 | required | §3.3.1 有效目录优先级、§3.5 C-EXEC-01 | B-01、E-05/07 | 设计已承接 |
| runtime-skill-execution#RULE-runtime-log-injection-001 | required | §3.5 C-LOG-01 注入 log，插件 logger 装配 | S-08，日志注入断言 | 设计已承接 |
| runtime-skill-execution#RULE-runtime-log-prefix-001 | required | §3.5 C-LOG-01 固定 module/action 前缀 | S-08，日志前缀断言 | 设计已承接 |
| runtime-skill-execution#RULE-runtime-skill-fail-loud-001 | required | §3.5 C-FAIL-01 显式错误、CLI stderr 和非零退出 | E-05，CLI 故障断言 | 设计已承接 |

## 8. 评审与后续交接

1. 本版以“不新增独立模型判断、直接复用 OpenClaw 当前 Agent”为设计边界，撤回 v0.1 的相反假设；不再追问用户是否愿意为独立判断增加费用。
2. 确认多候选流程和重启状态建议；核验目标版本原生目录、prompt/read/回执公开扩展，不把相邻版本源码当线上证据。
3. 保留明确限制：流程不可跳过不等于语义判断不会出错；若日后要求代码独立证明自然语言匹配唯一性，必须重新讨论额外约束或结构化 Skill 契约，不能靠隐藏的模型调用满足。
4. 本轮仅更新设计及 Spec 引用；业务代码、镜像、真实模型调用和部署仍未启动。Design Gate 检查规范承接，不替代用户产品确认和真实模型验收。
