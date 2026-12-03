# Goal agent 长程任务执行与跟随设计

- 日期：2026-12-03，UTC+8
- 状态：设计提案；本文不代表功能已经实现或完成运行验收。
- 范围：当前 `goal-agent-plugin`，单 Host、本地文件状态库，保留现有 Project 管理边界。
- 仓库基线：`bd562e398c4dce6829ed1c26bd004a4b5e739798` 加分析时的工作区改动。
- 参考源码：`better-paseo@f0b9e27467cde184cc67ecfa31747f6250eaf6d3`。
- 兼容基线：项目实际锁定的 `@getpaseo/plugin`、`@getpaseo/client` 0.17.6。

## 1. 目标与核心判断

把已存在的“后台调用 Agent、执行流水线、恢复请求”连成可持久恢复的执行协议。
用户关闭页面、设备断线、插件重载后，系统能够回答：哪次操作被接受、哪个会话正在做、
哪部分结果已经核实、还能否安全继续，以及为什么必须等待人处理。
恢复不等于所有场景都能无人值守推进：0.17.6 离线期间丢失的回合终结事实不可从历史完整恢复；
该窗口必须保留未知状态并走显式恢复，不能承诺自动认定成功。

采用增量补强方案：复用 `Scheduler`、`WorkflowPipeline`、`PaseoExecutor`、
`ExecutionCheckpointService`、`GoalRecoveryService` 和既有副作用对账。
增加统一的 Agent 操作记录和跟随器，收紧所有权、完成判定、退出与恢复语义。
不另建工作流服务，不把计划数组改成并行 DAG，不重写 Git/GitHub 交付器。

本文将用户上一轮的 `workfollow` 理解为 workflow 的执行与状态跟随。
长程能力分为两件事：一个模型回合运行很久，以及多个已结束回合之间的受限续跑。
前者不需要不停发送 prompt；后者需要独立的范围、预算、回合和证据约束。

### 1.1 对参考范式的纠正

`better-paseo/server/tasks/title-generation.ts` 的标题任务通过内存 `Map`、start/status RPC、
后台 workspace、helper agent 和 timeline 订阅跨越 RPC 时限。
该 Map 和 `checking/attempted` Set 不会在插件重启后恢复；标题任务也不是完整交付工作流。
其他模块持久化 usage、已读与停止标记，不能据此推断标题任务本身可持久恢复。

应借鉴：短 RPC、先订阅后发送、能力探测、事件配合定期核对、按版本拒绝旧结果。
应补强：持久操作意图、创建和发送结果对账、单写者、停止确认、回合身份以及完成证据。
不照搬以下做法：

- 代码实施使用插件数据目录：实施仍在 Project 派生的隔离 worktree 中进行。
- 所有任务结束即归档 workspace：Paseo 可能删除拥有的 worktree，实施现场必须保留。
- 导入 Paseo 私有模块：核心执行只依赖当前公开 SDK；缺少能力就报告限制。
- 把 timeline 文本或 Agent 的 `idle` 当作目标完成：它们都不能代替验收与独立审查。

### 1.2 验收后的用户体验

1. 创建、确认、恢复等动作保存后立即返回；页面展示“请求已接受”，不能先报执行成功。
2. 执行区展示规划、实施、验证、独立审查、交付，以及当前会话和最后核对时间。
3. 关闭客户端不取消任务；重新打开后先读持久状态，再跟随新变化。
4. 插件重载后重新附着已知会话；结果未知时进入核对状态，不自动创建第二个写会话。
5. 暂停/取消先显示“正在停止”；只有会话与相关后台工作停止得到确认，才释放写入占用。
6. 回合结束后要么按授权预算续跑，要么进入验证，要么明确阻塞；不会无限“继续”。
7. 完成结论继续受规格 hash、实施 SHA、必需证据、独立审查和交付策略共同约束。

## 2. 当前实现与实际缺口

以下事实以当前工作区为准。分析时执行器和 Project 基线解析等文件已有未提交修改，
实施前应再次核对，不能用本文覆盖这些修改。

| 位置 | 已具备 | 本设计需要补足 |
| --- | --- | --- |
| `index.server.ts` 的澄清 claim/run | 请求 ID、CAS、防迟到写回、后台执行、一次格式纠正 | Agent 句柄和发送意图未统一持久化；重启通常把澄清阻塞，不能可靠重新附着 |
| `server/execution/paseo.ts` | 隔离 worktree、planner/implementation 句柄、创建意图、停止确认、恢复来源链校验 | 将创建、发送、回合结束拆开记录；统一规划、实施与其他 Agent 调用的监控 |
| `server/execution/checkpoint.ts` | 单独检查点、运行句柄、经验注入恢复与 CAS 保留生命周期 | 不再让一个布尔式创建标记承担所有不确定状态；增加可关联操作 ID |
| `server/execution/wait.ts` | 长等待、超时后 refresh、AbortSignal | 默认等待窗口为 24 小时，运行中可继续循环；等待异常可能调用 archive，需区分断线和主动停止 |
| `server/scheduler.ts` | 30 秒 tick、全局串行 Goal 队列、每 Goal 持久锁、排队后重新检查 | queue/queued 是进程内状态；默认一小时租约没有定期续期；stop 等待队列可能被长回合拖住 |
| `server/state/store.ts` | 临时文件、文件 sync、rename、单实例写队列与 CAS | CAS 不是跨进程事务；不同 Store 实例也不共享队列；需限制同一 stateDir 的写者 |
| `server/execution/recovery.ts`、`server/recovery.ts` | 分阶段恢复、未知远端效果阻塞、固定提交恢复 | 把 Agent 创建与 prompt 发送也纳入可对账操作；先核实存活会话再考虑重派 |
| `index.server.ts` 的 `runPrompt` 与 reviewer | 后台 Agent、独立会话、provider 解析 | 澄清、审查、RSI 等调用缺少统一句柄台账；审查的只读要求不能仅靠 prompt |
| `client/screen.tsx`、`client/clarification-state.ts` | Project 快照；澄清忙时 2 秒、其他情况 15 秒轮询 | 单个任务缺少实时执行投影；重连与查询缓存应有明确版本语义 |
| `server/verification/*`、`server/delivery/*` | 必需证据、独立审查、同 SHA 交付、外部效果记录 | 继续作为完成真值，不由新跟随器重写 |

规划结果的 `dependsOn` 当前用于表达工作安排，实施器把整个计划交给同一实施 Agent。
不能据此声称每个计划步骤已经被单独调度、完成或可精确断点恢复。

## 3. 不变条件

1. **管理边界**：RPC 的 `workspaceId` 继续承载 `project:v1:<Project ID>`。
   持久新记录使用明确的 `projectScope`；真实执行空间另称 `executionWorkspaceId`。
2. **单写者**：一个本地 stateDir 只有一个运行时拥有写权限；第一版不支持网络共享目录或多机写入。
3. **先记录意图**：创建 workspace、创建 Agent、发送 prompt、主动停止均先写持久操作。
   RPC 返回前保存的接受记录就是待办；内存队列只负责唤醒。
4. **不确定就核对**：调用超时、列表漏项、未知会话状态都不是“操作没发生”的证明。
5. **停止优先**：暂停、取消、拒绝和新规格使旧回调失效；迟到结果只能留下观察，不推进业务状态。
6. **写入互斥**：旧写会话及其后台工作没有确认停止，不在同一 worktree 启动新实施或验证。
7. **证据绑定**：新投影不能把旧 attempt、旧规格、旧 SHA 的结果算进当前完成度。
8. **权限边界**：不自动回答权限请求，不静默换模型，不放宽已选模式，不自动扩大验收范围。
9. **观察独立**：UI 订阅关闭只释放 UI 资源；运行时卸载只分离控制，不等于取消 Goal。
10. **有限推进**：基础设施重试不消耗模型回合；模型续跑有次数和累计运行预算。

## 4. 结构与职责

```text
Paseo 客户端
  ├─ 既有 Goal / Recovery RPC ──> GoalService / RecoveryService
  └─ run.get / run.watch <─────── ExecutionReadModel
                                      ↑
                         只从持久事实生成投影
                                      ↑
Scheduler ──> WorkflowPipeline ──> AgentOperationService
   ↑                │                    │
   │                ├─ Verifier          ├─ PaseoExecutor：workspace / Agent / send
   │                └─ GitDelivery       └─ AgentFollower：事件 / refresh / 历史核对
   │
RuntimeOwnership ──> StateStore：operations / observations / checkpoints / runs / effects
```

这是四个模块职责，仍在同一插件进程中，不是四个服务：

- `AgentOperationService`：持久化每次外部调用及对账结果，校验所有者与操作代次。
- `AgentFollower`：每个活跃 Agent 最多一个服务端跟随器；UI 不直接拥有执行生命周期。
- `ExecutionReadModel`：统一生成 run.get、run.watch 和主快照使用的执行投影。
- `RuntimeOwnership`：保证 stateDir 写者唯一、生成运行时代次，控制卸载和迟到回调。

现有 `WorkflowPipeline` 仍决定下一业务阶段，`Scheduler` 仍决定何时派发。
跟随器只报告事实并发出合并的唤醒请求，不能在 timeline 回调里直接启动下一 Agent。

## 5. 持久数据与写入协议

### 5.1 Agent 操作记录

新增 `agent-operations/<operationId>.json`，schemaVersion 为 1。
`operationId` 是服务端生成的安全路径段；逻辑幂等键经 SHA-256 得到，不把 Project scope 直接当文件名。

| 字段 | 约束与含义 |
| --- | --- |
| `id`, `revision`, `schemaVersion` | 单记录 CAS 版本；revision 单调增加 |
| `projectScope`, `goalId` | 必须能通过既有归属检查 |
| `runId` / `clarificationRequestId` / `analysisId` | 三者恰有一个；不能拿不存在的 run 绑定澄清或 RSI |
| `stage` | `clarification`、`understanding`、`planning`、`implementation`、`review`、`rsi-analysis` |
| `round`, `generation`, `operationKey` | round 从 1 开始；新发送/重试代次不可复用旧结果 |
| `ownerEpoch` | 当前运行时 token；重新附着需通过 CAS 接管，不沿用旧回调资格 |
| `specHash`, `inputDigest`, `launchDigest` | 执行与审查必须绑定规格；澄清绑定输入与问题/答案版本 |
| `envelope` | 不可变的实际发送输入、systemPrompt、解析后的完整非凭据 launch、模板版本、经验版本引用 |
| `executionWorkspaceId`, `agentId` | 已知即保存；未知不填伪造值 |
| `intendedAgentId`, `createKey`, `messageId`, `turnId` | 预分配 Agent ID、创建幂等提示、发送身份、实际观察到的回合 ID |
| `state` | `prepared`、`creating`、`created`、`sending`、`following`、`attention`、`settled`、`stopping`、`uncertain`、`superseded` |
| `outcome` | 仅 settled 有：`completed`、`failed`、`canceled`；completed 只指匹配回合 |
| `terminalReceipt`, `resolution` | 持久终结事实；或经显式恢复放弃旧操作的行政结案，两者不能混淆 |
| `uncertainAtStep`, `reasonCode` | 明确未知发生在 workspace 创建、Agent 创建、发送、停止或读回 |
| `createdAt`, `updatedAt`, `submittedAt`, `settledAt` | ISO 时间；最后两项只在事实支持时填写 |
| `result` | 可选的受限结构结果、来源 turnId、摘要 digest；不复制无限增长的完整会话 |
| `pendingProjection` | 已结算但尚未写回 Goal/run 的投影任务；支持崩溃后补写 |

逻辑幂等键：
`projectScope + ownerRecordId + stage + round + generation + inputDigest + launchDigest`。
同一接受请求重复消费得到同一操作；显式重试产生新 generation 或新 run。
不能仅用 `goalId` 防重，否则后续实施回合和显式重试会被误吞。
首次 prepared 即冻结 envelope，JSON 编码后最多 256 KiB；超限拒绝，不截断再发送。
身份由已接受记录预分配，digest 仅校验 envelope，不能在重启时重算输入再另建操作。
凭据继续由原 provider 配置引用，不把认证环境或密钥复制到 envelope；
如果某个必需选项无法以非凭据快照或稳定引用恢复，该配置不支持自动重建。
恢复时消费原 envelope，不重新解析 automatic、不重新选经验、不重新套新版模板。
原模型或约束已经不可用时阻塞，由显式新授权生成另一代操作。

持久操作记录是 Agent 调用真值，检查点继续保存执行现场和经验注入。
操作 settled 后先保存结果与 `pendingProjection`，再按 5.4 的提交协议写回。
若投影失败，重启只重做已提交投影，不重新调用模型。
没有文件系统级多文件事务；应用层提交日志使每个中间状态能重放或明确阻塞。

### 5.2 执行观察记录

新增 `agent-observations/<operationId>.json`，schemaVersion 为 1：

- `revision`、操作身份、Agent/turn 身份、`sourceEpoch`、最后可证明的游标。
- `runtimeStatus`、`pendingPermissionCount`、`backgroundWorkCount`、`lastObservedAt`。
- `lastActivityAt`：仅真实 provider/timeline 活动推进；轮询成功不能刷新它。
- `observationState`：`live`、`reconnecting`、`stale`、`gap`、`unavailable`。
- 有界输出尾部、已观察 usage、`usageCompleteness: known | partial | unknown`。

另增 `agent-background-work/<operationId>.json` 保存有界后台工作账本；
不能只存数量。每项保存 provider session 身份（可获得时）、id、kind、startedAt、
可用的 stopToken、首次/最后观察时间、停止请求和宿主确认。
stopToken 作为本地控制凭据限制读取，不下发到 UI 或普通日志。
最多记录 256 项，超限标 `inventoryIncomplete` 并阻止停止确认，不能丢弃早期项目再报清空。
session 身份不可获得、变更或清单曾出现错误时标 `inventoryUncertain`。

运行时存活由 `lastObservedAt` 表示，模型是否推进由 `lastActivityAt` 表示。
只有心跳而没有输出，不能把任务标成“正在取得进展”；长时间无输出也不能直接判死。

生命周期变化立即写盘；流式文本最多每秒写一次，每条尾部最多 8 KiB。
完整 timeline 留在 Paseo；JSON 转义后的整个观察记录限制 64 KiB。
每 30 秒按 lastObservedAt 更新一次安静但仍在线的观察记录。
磁盘失败后禁止发起新副作用，展示 `STATE_WRITE_FAILED`；不把故障转成模型失败。
观察失败不清空上一次事实，保留时间并标记陈旧。

### 5.3 身份与跨记录核验

所有状态推进同时核对：

- Project 归属、Goal 可见性和当前政策。
- 最新 run/request、规格/输入 digest、操作 generation。
- 当前 runtime ownerEpoch 和单记录 revision。
- 实施 worktree 的真实目录、workspace 归属和基线；验证另需当前 HEAD。

同一个进程中也禁止绕过 Service 直接写这些新集合。
操作与旧检查点矛盾时停止推进并报告 `BINDING_CONFLICT`，不能挑较新的时间戳猜测。
不同记录的时间戳没有全局因果顺序。

### 5.4 跨记录提交与投影收据

新增一个进程内 `GoalMutationCoordinator`，按 goalId 串行化**所有**相关业务写者：
GoalService、RecoveryService、Scheduler、Pipeline、操作回调及检查点。
同一 stateDir 仍只允许一个 Store 实例。锁只覆盖本地读取、校验、日志和物化，
绝不覆盖 provider、Git、shell 或模型等待。
控制器不能先在锁外读 Goal，随后只对 run 做 CAS。

新增 `workflow-transitions/<transitionId>.json`，只记录这些跨记录状态提交，
不记录 token 或替代已有领域模型。字段为 goalId、递增 controlSequence、
expectedRevisions、固定 afterImages、operationId、state 和各参与记录的物化收据。
涉及共享资源的日志额外保存 resourceKeys、expectedResourceRevisions，
并将 reservation 的递增 controlRevision 作为跨 Goal 的资源恢复序列。
state 为 prepared/committed/materialized/aborted；限制单条 1 MiB，超限不提交。

协议顺序：

1. 进入 Goal 临界区，先补完该 Goal 的既有 committed 记录，再读取全部参与事实并校验。
2. 写 prepared 日志及明确的目标快照。此时没有业务提交，失败恢复可弃置。
3. 将同一日志 CAS 为 committed。这是唯一权威提交点；提交前没有外部调用。
4. 依次物化 Goal、run、checkpoint、operation、workflow-budgets、reservation；
   预算账本与其他目标同等参与 expectedRevisions、afterImages 和物化收据。每条目标保存
   `lastAppliedTransitionId` 与 controlRevision，未涉及的集合跳过。
5. 每个目标写成功后登记收据；若写已成功而收据未落盘，恢复用目标标记识别，不重复推进。
6. 全部物化后清 pendingProjection，标日志 materialized，再释放临界区。

任一后续写失败，committed 决策仍有效，暂停该 Goal 新副作用直到补写完成；
读取投影用已提交 afterImages 覆盖未物化原记录，或返回 stale，不能暴露混合状态为通过。
因此切片 A 就必须让现有 snapshot 经过该提交视图，不能等 B 才处理一致性。
重启按 controlSequence 重放；后续业务写必须先补完旧提交，不能越过缺口。
目标 revision 与日志预期及收据均不匹配时报告损坏，不覆盖更高版本。
只有 materialized 日志可做保留期压缩；未物化日志及其 afterImages 永不自动删除。

暂停/取消与结果投影使用同一临界区和提交点，先提交者决定顺序；
结果投影在取消之后进锁就被拒绝。业务阶段提交成功而 pendingProjection 未清理时，
重启依据 transitionId 与目标收据识别“已经应用”，不能因 revision 改变就错误阻塞。
reservation 属于 Host 共享资源，提交它时还取得统一的 Host 控制锁，
锁顺序固定为 Host→Goal，避免两个 Goal 同时占槽；无 Host 资源变更时只取 Goal 锁。
取得 Host 锁后，**先**按每个共享记录的 revision 链补完所有 Goal 涉及该资源的 committed
转移，再取得本次目标的 Goal 锁、校验新占用；不能只恢复本次 Goal。
恢复其他 Goal 时逐个取其 Goal 锁并释放，不持有本次 Goal 锁去重放另一 Goal。
任何未物化共享转移无法修复时阻塞该共享资源的全部新副作用，
其他 Goal 不得根据旧 reservation 另行提交。禁止先取 Goal 锁再升级请求 Host 锁。
预算预占、转 used、退款、活跃区间结算也通过此提交器物化；
预算和发送意图有任一未物化时，dispatcher 不得发送。

## 6. 创建、发送与回合跟随

### 6.1 正常路径

1. 短 RPC 只保存接受请求。澄清先保留已有 claim，确认保留规格 revision/hash，
   恢复保留已有 recoveryRequest；之后唤醒队列。
2. dispatcher 读回最新政策、归属、操作占用和预算；准备 operation。
3. 创建 worktree 前保存创建意图及确定的分支/slug。已有匹配 workspace 则核对复用。
4. 创建 Agent **不附带 prompt**。预先保存 UUID intendedAgentId，
   创建时传入该 agentId、固定 createKey、关联 metadata 和 envelope 中的完整 launch。
5. 获得句柄立即保存，再建立 timeline、Agent 状态及 backgroundWork 观察；等待 ready。
   订阅准备失败则不发送 prompt，可由有界基础设施重试重新观察。
6. 发送前再检查停止/版本；保存固定 messageId、输入 digest 和 `sending`，调用 `agent.send`。
7. 收到可匹配的消息/回合证据后进入 following；回合结束事件只是一次核对触发。
8. 核对实际回合结果、权限、后台工作与停止状态；保存 settled 及结果，再做幂等业务投影。

第 4 步修正了当前“create 立即带 prompt”的窗口：Agent 可能在句柄落盘或订阅建立前就开始。
Paseo 0.17.6 的 `PaseoAgentCreateOptions` 支持 `idempotencyKey`、metadata 和可选 prompt；
`send` 支持 `messageId`。这些是关联手段，不能未经实测就宣称所有 provider 具有永久去重保证。

### 6.2 必须分开的异常窗口

| 中断窗口 | 恢复动作 |
| --- | --- |
| prepared，尚未写 creating | 没有创建意图，可检查授权后创建 |
| creating，workspace/Agent ID 未落盘 | 查询 metadata、分支/slug、创建 key 等关联事实；完整分页核对 |
| 唯一匹配对象 | 验证 Project、目录、配置 digest 后保存句柄，重新附着 |
| 多个匹配、列表不完整、调用仍可能处理中 | uncertain；不新增写会话 |
| 创建请求有明确失败或宿主提供终态“未创建” | 可使用同一操作重试；普通空列表不构成该证明 |
| created，尚未写 sending | 可重新建订阅，再发同一持久消息 |
| sending，响应丢失 | 用消息身份和 timeline 历史核对是否接受；无法证明则 uncertain，不盲目重发 |
| matching turn 已结束但业务写回未完成 | 保存/复用该回合结果，重做 pendingProjection |
| 停止调用超时 | 停止状态未知，保留占用；重复核对同一会话，不创建替代会话 |

Agent 创建响应丢失时优先 `agents.ref(intendedAgentId).refresh()`，
避免每次扫描整个 Host；宿主未按预分配 ID 创建、身份不符或返回不确定时保持 uncertain。
metadata/分页扫描只作旧操作或兼容对账，找不到不等于创建没发生。
`requestId` 可能只是 RPC 关联 ID，不能当作宿主去重承诺。
若宿主实测不能稳定回读 messageId，首次发送仍可执行，但丢失响应后的自动重发必须关闭。
关联标签/metadata 会被外部编辑，不能代替本地操作记录和目录/Project 验证。
经验注入计数移到发送被实际观察为已接受之后：无 prompt 的 Agent 创建成功不算使用经验。
pendingMemoryInjection 与操作保存同一组版本引用；发送未知时保留，核实接受后幂等补记，
再清除 pending；不得先计数或重新检索当前版本代替原注入。

### 6.3 断线与历史

SDK 文档明确：timeline 是 live-only，`subscription_restored` 不补历史；
`replacement` 使旧 epoch 失效。因此：

1. 先建立 live 观察并暂存事件，再用已保存 cursor refetch 缺失历史。
2. 有稳定序号的投影按 `(agentId, epoch, seq)` 去重；终结状态按 operation/turn 去重。
3. live chunk 若没有可与历史一致匹配的序号，只做临时展示；历史回读整体替换对应回合。
   不能把没有身份的 live 文本再追加到 refetch 的完整文本上。
4. epoch 变化、reset、gap 或游标不可推进时清理临时尾部，读取该回合的有限历史并重建。
5. 补历史失败标 stale/gap；保持任务事实，不因为观察异常 archive Agent。
6. 每次重连核对权限、活动回合及 backgroundWork；不只重连 timeline。

匹配回合完成使用实际 turn 终结事实，不使用一次 `idle` 更新推断。
0.17.6 的终结事件属于 live stream，历史条目有消息和 turn 关联但没有完整 outcome。
`waitForFinish` 也不能作为任意过去 turn 的查询 API；不能用会话中“最后一条回复”冒充本次回复。

绑定规则及能力降级：

| 可获得事实 | 自动动作 |
| --- | --- |
| user_message 的 clientMessageId/messageId 与持久 messageId 匹配，并能取得所在 turnId | 绑定该 operation→turn；同会话只允许一个控制器发送槽 |
| 该绑定 turn 的 live 终结事件 | 立即同步排队保存 terminalReceipt：agentId/session/turnId、outcome、来源与时间；后续才唤醒业务推进 |
| 重载后原 turn 仍 active，ID 和消息绑定一致 | 重新附着，等待今后的匹配终结事件 |
| terminalReceipt 已持久，业务尚未投影 | 读回该 turn 内容并补投影；不等待另一次终结事件 |
| 离线时已经结束、没有持久 terminalReceipt | `TERMINAL_UNPROVEN`；回读文字只展示，不能自动标成功 |
| turnId 缺失，或 message 无法唯一绑定，或有人往受管会话发送了额外消息 | `TURN_BINDING_UNAVAILABLE`；阻止自动完成/多回合，不按时间先后猜测 |

最后两项通过既有 recover RPC 的显式 retry 路径处理：先确认原会话和后台工作停止，
将旧操作标 superseded，记录操作者、原因、停止证明和新 attempt；旧 outcome 保持未知。
然后 `retry-implementation` 检查既有代码再执行；只有满足既有 head/spec 条件时才允许
`retry-verification`。不能将用户点击“继续”解释成原回合成功的人工证据。
同一未证明回合的普通 continue 只能重新核对，不会重发 prompt。

### 6.4 运行开销

- 活跃 Agent 的 refresh 兜底 15 秒一次；单次超时 10 秒，同 Agent 不重叠请求。
- 连续连接失败退避 5/10/20/40/60 秒，最多 60 秒，附 ±20% 抖动。
- 活跃跟随器共享兜底调度，不为每条 token 建 timer；终态立即释放观察。
- 用户等待不轮询 timeline 文本；CI/否决窗口仍使用现有调度检查。
- Hook 只过滤受管 Agent 并登记唤醒，不能 await 模型、全量恢复或长队列。
- 正常恢复不从磁盘读取 provider 私有 session，不直接连接 Paseo 内部 DaemonClient。

## 7. 所有权、租约与停止

### 7.1 stateDir 单写者

新增本地 `RuntimeOwnership`：对 stateDir 取 canonical realpath，用排他创建的
`.runtime-owner.lock` 保存 PID、随机 token、启动身份与获取时间。
获取、检查、回收使用短期互斥保护，可复用迁移锁的序列化思路，不能把迁移锁长期占住。
迁移及任何写型 RPC 也必须在取得运行时写权限后执行。

- 活进程的锁不因过期而抢占；PID 存活而启动身份不清楚时报告冲突，等待确认。
- 仅确认持有进程死亡，或正常卸载已完成控制器退出，才允许接管。
- 新运行时生成 ownerEpoch，并 CAS 接管待恢复操作。旧 epoch 的回调不再能投影。
- 另一个插件实例指向同一目录时只提供诊断/只读历史，写操作返回 `STATE_OWNER_CONFLICT`。
- 进程独占不能阻止用户手工改 JSON；损坏或身份冲突继续按现有状态错误处理。

第一版不做分布式租约，不对 NFS/跨机器共享 stateDir 作恢复承诺。
现有 `StateStore.compareAndSwap` 只在唯一写者、同一 Store 的前提下用于协议。

### 7.2 调度锁与资源占用分开

保留全局串行执行策略。新增 `runtime-reservations` 的单条 `host-execution` 记录，
只表示实施/规划/审查/本地验证使用的执行槽，不是另一个工作流状态机。
包含 projectScope、goalId、runId、worktree 身份、ownerEpoch、状态和已知 Agent IDs。
一个槽是当前规模下的最小选择；后续确有需求再改为资源集合。

既有 Goal dispatch lease 默认一小时，改为每 30 秒续期，仅当前 executionId/ownerEpoch 可续。
租约失效表示需要核对，不表示 Agent 已停止。重启先核对 reservation 对应会话，
再恢复或释放；queued Set 丢失不能使其失去互斥。
reservation 与调度锁分两次写，dispatcher 启动副作用前必须同时核对二者；
任一缺失或不一致先修复本地 claim，不能直接启动。

权限等待、断线、停止未知均保留执行槽；CI、人工 PR 审批、否决窗口在确认没有活跃写者后释放。
澄清/RSI 使用独立有界分析槽，并发上限 2，必须已验证只读能力。
因此“Goal 全局串行”不被误描述为“宿主绝对没有其他 Agent”。
核对/停止请求有独立控制通道，不排在占用执行槽的长回合后面。

### 7.3 用户停止与运行时卸载

| 事件 | 行为 |
| --- | --- |
| 用户暂停/取消 | 先保存用户意图；停止该任务的活跃会话和相关后台工作，逐个核实 |
| 会话停止但 provider 后台 shell 仍在运行 | 仍为 stopping；不能开始验证或下一次实施 |
| 无法列出后台工作 | 无法证明停止时保持 unknown；不把字段缺失当成数量 0 |
| 客户端断线、离开页面 | 仅释放 UI 订阅，执行不变 |
| 插件 reload / settings 重建运行时 | 停止派发和本地等待、保存观察、释放订阅，不主动 archive 实施 Agent |
| daemon 不可达 | observation 陈旧，操作待核对；不能断言任务失败或完成 |

停止顺序固定：保存停止意图→读取当前 session 和完整后台账本→停止每个可停止 item，
持久化 itemId/stopToken 对应的确认→archive Agent→核对会话不再 active 以及账本均有处置证明。
archive 之前补收清单，避免 archive 后丢失旧 session 的后台项目。
若 Agent 仍在运行且过程中发现新 item，纳入同一停止操作并继续核对。
SDK 没有跨 session 的清单完整性证明；单独一次新空列表不能消除旧 item。
宿主明确确认停止同一 item，或同一连续 session 的完整清单在停止后不再包含它，
才可结清该 item；跨断线/session 变更后无法关联的项目保留未知并由人确认处理。
从未获得完整清单也不能自动声称“没有后台工作”。
停止实现沿用公开 `agent.archive` 和 `backgroundWork.stop/list`，
不承诺跟踪宿主/提供方没有纳管的任意外部进程。
不新增通用 shell RPC 或权限应答 RPC，也不为 Stop 依赖 Paseo 私有模块。

卸载控制器目标在 5 秒内分离；其 AbortSignal 仅中断本地等待，
与用户停止使用不同的 typed reason，避免误归档长程 Agent。
若仍有外部命令或受管状态写入正在进行，不能超时后释放写锁让新运行时并行写入；
保留所有权并报告退出未完成，由宿主结束旧进程后再接管。
发起前已通过的外部调用无法靠 epoch 撤回，迟到效果仍必须对账，不能宣称严格 exactly-once。

## 8. 受限多回合执行

### 8.1 默认与预算

现有长回合不需要启用多回合。新政策放在每个 Project，Goal/run 接受时固化快照：

| 配置 | 默认 / 上限 | 语义 |
| --- | --- | --- |
| `maxImplementationTurns` | 1 / 10 | 包含首次发送；默认保留一次实施回合 |
| `maxImplementationActiveMinutes` | 240 / 1440 | 实施阶段累计主动运行时间；重启与续跑不重置 |
| `maxAnalysisActiveMinutes` | 30 / 120 | 澄清/规划/审查单阶段累计；格式纠正共用预算 |
| `maxNoProgressTurns` | 2 / 3 | 多回合中连续无可核对进展的停止阈值 |
| `inactivityWarningMinutes` | 15 / 120 | 仅提示；不是超时杀会话阈值 |

用户明确配置大于 1 的 turns 才开启自动续跑。Host 默认只影响新绑定 Project。
配置收紧立即阻止下一次发送；配置放宽不扩大已接受 run，需用户显式恢复形成新预算授权。
分析格式纠正最多一次，属于同阶段新操作；不得消除原失败记录。

活跃时间分段持久化，不依赖一次 `setTimeout`。已知权限等待不计主动时间；
断线期间状态不明的时间保守计入。恢复后先处理已保存的预算截止，再考虑新动作。
不提供无法可靠计量的默认美元硬上限；usage 不完整时明示 partial/unknown，不补 0。
预算到期只产生停止请求，停止确认完成前不能释放执行槽。

新增 `workflow-budgets/<authorizationId>.json`：scope、goal、源授权请求、
policySnapshot、usedTurns、reservedTurns、chargedActiveMs、openInterval、
noProgressStreak、最近进展摘要和 revision。
run/操作只引用 authorizationId；新 attempt 本身不刷新累计额度。
首次确认生成实施授权，澄清接受请求生成分析授权；该授权只覆盖对应目标与阶段。
操作保存预算预占 ID，并与发送意图一起通过 5.4 提交：

- 写 sending 前按 operationId 预占一轮；sending 未知一直占用额度。
- 观察到消息实际接受时将预占转 used；重复事件不重复计费。
- 仅证明未接受时才退款，取消未知请求也不能退款。
- 活跃区间起点随发送意图落盘，每 30 秒结算；崩溃后未闭区间保守结算到重新核对时刻。
- 已知 attention 暂停区间；新轮次从剩余额度继续。预算耗尽请求停止，不伪造停止成功。

continue、格式纠正和默认 retry 继承 authorizationId 与已耗额度；
retry 不得因新 runId 规避上限。预算不足时 recover 返回 `BUDGET_EXHAUSTED`。
既有 recover 输入增加可选 `budgetExtension: { additionalTurns, additionalActiveMinutes,
expectedAuthorizationRevision }`；仅在显式用户恢复动作中校验 Project 上限并创建新的授权，
引用 parentAuthorizationId、保留父消耗。相同 recovery requestId 重放不会重复扩额。
恢复 UI 明示本次追加额度；未提供 extension 不隐式扩额。
共享 Host 分析槽不改变各 authorization 的独立预算归属。

### 8.2 何时发送下一轮

仅当以下条件全部满足时，在**同一个已知会话**发送新一轮：

1. 前一操作的实际回合完成，无待处理权限、后台写者或停止未知。
2. Goal/run/spec 与用户授权仍有效，工作树归属/HEAD 没有未经解释的变化。
3. Agent 返回合法结构续跑请求，且需要的仍是同一已确认目标的剩余实施。
4. 次数、活跃时间及连续无进展预算均允许。
5. 下一发送操作已持久化，并具有独立 messageId。

新增实施输出协议：
`disposition: ready_for_verification | continue_implementation | blocked`，
附 `remainingWork`、`claimedAcceptanceIds` 和 `blockReason`。
接受的 criterion ID 必须属于当前规格；未知 ID、需要新用户决定或扩大范围则阻塞。
这个结构只决定是否有理由申请续跑；claimedAcceptanceIds 永远不是通过证据。

为兼容现有自由文本回复，缺少结构协议时仍走既有验证路径，绝不凭关键词自动续跑。
`ready_for_verification` 也必须核对后台写者、固定提交，然后验证和独立审查。

进展依据：固定 worktree 的 HEAD、受管路径 diff/untracked 内容摘要、以及控制器验证过的阶段产物。
只换说法、token 增长、反复改计划不算进展；新文件也必须参与内容摘要。
摘要计算有路径/字节限制，超限返回 unknown 并阻塞自动续跑，不把 unknown 算进展。
达到无进展或次数阈值就保留现场并报告原因，不静默切模型或重建“全新”Agent 重置预算。

### 8.3 验证失败不自动无限修复

第一版只支持实施阶段内的受限续跑。
客观验证或独立审查失败后，沿用显式 `retry-implementation` / `retry-verification`，
新 attempt 保留来源、失败证据和旧会话停止核验。
不自动把任意失败测试反馈回模型，更不能让模型改验收命令使测试通过。
上下文耗尽后的自动换会话、自动并行 DAG 和自编工具链不在本设计范围。

## 9. RPC、订阅与页面投影

### 9.1 保留动作入口

继续使用 `goal.create`、`goal.confirm`、`goal.recover`、`goal.action` 等既有入口，
不再增加一套 workflow.start/continue/cancel 造成双重状态机。
新增记录是其接受请求的执行实现。
现有尚无客户端 requestId 的创建类 RPC 增加可选 requestId。
新增 `accepted-requests/<hash(scope,action,requestId)>.json`，
唯一键是 `(scope, action, requestId)`，payloadDigest 只检测同 ID 不同载荷：
同键同载荷返回原结果，同键不同载荷返回 `REQUEST_ID_CONFLICT`；
不同 requestId 的相同内容允许成为两个独立请求。
旧客户端仍支持，但不承诺旧客户端网络重试不会重复创建 Goal。
已有 recovery requestId 保持原语义。
所有新 name 用小写点号/连字符，不出现 camelCase RPC 名。

普通动作 RPC 的服务端工作限制为校验及本地持久化，目标 p95 小于 1 秒，
对外等待硬上限 5 秒；模型发现/创建/等待不能留在接受路径。
超过本地写入预算必须返回结果未知并允许用同 requestId 查接受记录，
不能取消底层写入后直接声称拒绝；响应边界前后的持久请求都由 dispatcher 幂等消费。
请求验证失败可以即时拒绝；已接受但 provider 不可用保存为可解释的阻塞。

接受记录保存预分配 goalId/targetRunId、不可变输入、state: accepted/materialized/rejected、
返回结果引用与 rejection code。先保存接受记录，再幂等创建目标/请求；
二者之间崩溃由 dispatcher 使用预分配 ID 补写，不能另分配一个 Goal。
本地校验后仍因状态改变拒绝的请求保存 rejected，不启动模型。
恢复时先处理接受记录，再扫描 Goal 待办。
创建响应丢失的客户端**重放原 RPC 和同 requestId**即可得到原接受结果和 goalId，
不要求它先知道 goalId，也不另增一个查询端点。
去重记录与被引用目标同生命周期保留，不做会使旧 requestId 再生的短 TTL 删除。

### 9.2 两个读取契约

新增 `shared/execution-rpc.ts`，使用明确 Zod schema：

| 契约 | 输入 | 输出 |
| --- | --- | --- |
| `goal-agent.run.get` | workspaceId、goalId、runId 可选 | 指定/最新 attempt 的执行投影；澄清期可返回无 run 的当前 operation |
| `goal-agent.run.watch` | workspaceId、goalId、runId 可选、afterVersion 可选 | `defineSubscription`：snapshot、changed、heartbeat、reset |

版本为 `runtimeEpoch:projectedRevision`。同 epoch 下 revision 单调，重启发 reset 和完整投影；
afterVersion 只用于识别基线，**不承诺重放整个事件日志**。
不另造事件溯源存储：原始事实在 operations/runs/evidence 中，漏通知可读 get 修复。

投影字段：

- `goalStatus`、`stage`、`stageState`，不强塞所有运行时状态进 GoalStatus。
- 当前/来源 attempt、当前 operation/round、executionWorkspaceId、可跳转 Agent ID。
- specHash、baseSha/headSha、有效证据摘要、Not run 列表。
- observationState、lastObservedAt、lastActivityAt、gap、usageCompleteness。
- stopRequested/stopConfirmed、blockedReasonCode、允许的恢复动作及原因。
- current/requested turn 和预算消耗，不显示凭空计算的“完成百分比”。

服务端注册监听后读一次最新投影，缓冲期间的变化并按 revision 合并，避免首快照与增量之间漏更新。
run.watch 处理器必须同步返回并注册 push/清理；不能返回一个覆盖整个模型执行的 Promise。
推送最多每秒一次，阶段/停止/权限/终态立即发，慢消费者只保留最新投影，单事件上限 64 KiB。
订阅 signal 只清理该订阅，不能传给执行器当取消信号。

### 9.3 客户端

主快照和 run.get/watch 共用 ExecutionReadModel，避免列表、详情和证据摘要各算一套。
主快照只带轻量执行摘要，用户打开 Goal 才跟随该任务。
watch 可用时以推送为主，30 秒 get 核对；失败时活跃任务 5 秒、安静任务 30 秒轮询，
失败退避上限 60 秒并显示状态陈旧。
若没有订阅 API，以相同 get 轮询降级；Project 切换释放旧订阅并按 scope 隔离 query key。

页面复用当前执行区和恢复控件，增加会话链接、停止中、连接中断、最后核对时间和预算说明。
不复制 Paseo 全量聊天时间线，不把所有工具输出塞进 Goal 总快照。
`background: true` 会话可能被宿主隐藏；无法导航时仍显示可复制的 Agent ID 和明确原因，
真实导航能力在隔离实例验收，不能先承诺后台 Agent 一定可开 tab。
权限处理继续跳转宿主；插件不生成 Allow/Deny 按钮。

## 10. 重启、迁移与回滚

### 10.1 启动恢复次序

1. 读取必要设置和 `meta/workflow-runtime`，执行**无写入**的 minReaderVersion 预检。
2. 获取 stateDir 写者锁，重新检查能力标记；通过后才允许任何现有或新迁移。
   不支持版本或所有权冲突时只读诊断，不执行迁移、不启动调度。
3. 先重放 committed 控制提交和未物化接受记录，再读取未结算操作、检查点、
   recoveryRequest、reservation 和待对账外部 effects。
4. 先观察与对账已有会话和远端效果；未知结果持续占用对应资源。
5. 补写 settled 操作的业务投影与经验注入追踪；不得重复发 prompt。
6. 重建跟随器和内存队列；恢复预算，再允许派发新操作。

对账必须可分批进行，不能在 `agent.turn.before` 中 await 全量恢复。
没有任何客户端时插件仍可由运行时生命周期启动；不靠“用户打开页面”当执行引擎。
若当前宿主启动只在首次获得 `{ paseo }` 后可用，就明确显示“等待宿主连接”，
持久接受记录仍待处理，不声称已自主运行。
完整冷启动后、没有任何 `{ paseo }` 上下文时的无人值守唤醒属于宿主能力前提：
0.17.6 的 contribution 参数不能凭空构造该 API。第一版承诺“获得宿主上下文后恢复”，
不通过导入私有模块填补；若要求零客户端冷启动自动执行，需要宿主提供公开启动上下文。

### 10.2 旧记录

- 不迁移或覆盖已结束 run/evidence；它们继续按既有读取器展示。
- 已有 planner/implementation 句柄可合成 `legacy-observation` 迁移记录，只允许观察和读回；
  不补造 messageId、turnId 或提交历史。
- 旧 pendingAgentLaunch、无法确定身份的澄清、无审查句柄的在途审查进入明确阻塞。
  旧澄清不因重启就自动再调用模型；保留已填答案。
- 若可核实旧实际回合，显式继续可把已有记录接入新控制器；否则走原有人工恢复资格检查。
- 同时存在 legacy 与 managed 调度器被禁止；某个 run 固定 runtimeVersion，不能双派发。

### 10.3 发布与可逆性

分“能读新格式的兼容版本”和“启用托管操作的版本”发布。
兼容版本先认识新集合与 `meta/workflow-runtime` 的 minReaderVersion，
遇到更高版本拒绝写，不静默忽略；再启用新控制器。
它必须同时实现版本预检、Host reservation 识别、managed run 跳过和安全停止/诊断：
不能只有 schema 读取器。回滚后旧调度路径永久跳过 runtimeVersion=managed 的在途记录，
不释放其 reservation，也不重放创建/发送；只允许可证明的观察/停止。
缺少观察能力时展示受限运行并保留占用，不能因为回滚就接管实施。
回滚目标是该兼容版本，不是任意历史 commit。
当前老二进制不会自动理解未来标记，不能声称只加一个 marker 就能阻止旧版本误写。

切换前停止接收新副作用、分离控制器、备份已静止的 stateDir。
已有 Paseo 会话还可运行；恢复版本先核对句柄，不回放创建/发送。
正常回滚不删新记录、不还原活跃状态备份，也不删实施 worktree；
恢复备份只允许在所有相关会话与远端效果核实后由人操作。
禁用新控制器只能停止新任务，不能把不明操作交还旧调度器盲目执行。

## 11. 工作区、权限与清理

| 阶段 | 运行目录 / 生命周期 | 权限要求 |
| --- | --- | --- |
| 澄清 / 理解 | 项目上下文的只读分析 workspace；保留结果与句柄供恢复 | 已验证的 provider 只读模式；不支持则阻塞，不回退到可写 |
| 规划 | 已记录基线的执行 worktree；与实施共享现场 | 只读模式，禁止以“只规划”prompt 代替能力限制 |
| 实施 | 已确认 Project 的隔离 worktree | 固化用户选择的 launch；路径边界和后续 diff 检查继续保留 |
| 独立审查 | 同一固定提交的独立 Agent 会话；与实施会话分离 | 只读，HEAD/工作树审前审后核验；检查若需写构建产物则由受信验证器负责 |
| RSI | 当前 Project 的已核实分析目录 | 延用只读门禁，持久化分析调用身份 |
| 标题等纯文本 helper | 插件数据目录的中性 workspace | 最小权限；不作为代码实施路径 |

Provider 只读模式是能力约束的一部分，不承诺隔离所有网络/MCP 副作用。
不继承无关 MCP 预批准，能力不可验证时报告限制；不复制参考插件通过读取私人配置关闭 MCP 的方案。
模型不可用就等待或由用户重选；不能自行为高风险动作切到更宽权限模式。

停止普通 Agent 与归档整个 workspace 分离。实施失败、暂停、取消均保留现场；
临时分析 workspace 仅在操作结果、停止与无未决依赖全部持久化后才可清理。
清理失败写 `cleanupPending` 审计记录，不把已核实业务完成倒退成实施失败。
清理不在第一版新增自动删除 worktree 功能。

## 12. 实施切片与文件接口

完整改造超过 8 个文件，因此拆成三个可独立交付的切片。
每片上线后必须可用，后片永不实现时也不破坏已有路径。
本次只提交设计文档，不修改上述实现。

### A. 可恢复 Agent 调用与有限退出

先做最小可用改造：不加新 UI，不启用自动多回合。

- 新增 `shared/agent-operation.ts`：操作与观察 schema。
- 新增 `server/execution/operations.ts`：claim、创建/发送意图、对账、pendingProjection。
- 新增 `server/state/runtime-ownership.ts`：本地独占、ownerEpoch、写入门禁与有限退出。
- 新增 `server/state/goal-mutations.ts`：短临界区、控制提交日志、物化收据和读取覆盖。
- 修改 `server/goals/service.ts`、`server/goals/recovery.ts`、`server/snapshot.ts`：
  所有 Goal 写者和旧读取面接入提交视图，接受记录重放与未知终态的显式恢复。
- 修改 `server/execution/paseo.ts`、`wait.ts`、`checkpoint.ts`：不带 prompt 创建、
  保存句柄再 send、detach 与 stop 分离、匹配实际回合。
- 修改 `server/scheduler.ts`：持久 reservation、续期、核对优先、停止不等待模型回合。
- 修改 `index.server.ts`：澄清/reviewer/RSI 通过统一操作；Hook 只短暂登记唤醒。
- 修改 `server/execution/recovery.ts`、`server/recovery.ts`：接管及未知操作的恢复路由。
- 修改 `server/provider.ts`：统一只读 launch 解析，保留完整且经验证的限制。
- 增加兼容读取与 runtimeVersion 标记；更新运维文档。

交付价值：关闭客户端后任务继续，重载可找回新任务句柄，未知发送不重复执行，
暂停/权限/旧任务仍沿用原有业务入口。
这是优先实施的最小方案，不依赖 B/C 才能正确运行。

### B. 可靠跟随与执行投影

- 新增 `server/execution/follower.ts`：live 事件、历史修复、兜底核对、有界观察写入。
- 新增 `server/execution/read-model.ts` 与 `shared/execution-rpc.ts`：get/watch 和统一投影。
- 修改 `server/snapshot.ts`、`shared/snapshot.ts`：复用轻量执行摘要。
- 新增 `client/use-execution-follow.ts`，修改 `client/goal-workspace.tsx`、
  `client/goal-recovery-view.ts`、`client/messages.ts` 与 locale 资源。
- 修改 `index.server.ts`：注册订阅，生命周期清理不取消执行。

交付价值：详情实时更新，断线有明确信息，跨设备与主快照一致。
缺少订阅能力仍使用 get 轮询，不影响 A。

### C. 显式预算下的多回合实施

- 新增 `server/execution/continuation.ts`：结构请求、剩余工作与进展核验、预算判断。
- 修改 `shared/project.ts`、`shared/settings.ts`、`shared/model.ts`、
  `shared/rpc.ts`、`server/projects/registry.ts` 和设置 RPC/UI：Project 政策、
  authorization 累计账本、run 固化预算与显式追加额度。
- 修改 `server/execution/pipeline.ts`、`paseo.ts`：同会话新操作、终结后续跑、达到限额停止。
- 更新恢复提示和运行说明；保留显式重试与证据隔离。

交付价值：用户配置多回合后，已确认范围内的剩余实施可自动推进；
默认一次回合，A/B 用户行为保持稳定。

## 13. 验证与故障注入

所有行为切片写与审分离。审查者实际运行检查，标清 Not run；
整合后文件或 HEAD 变化必须最终复验。
下表是后续实施的验收清单，不是本次已通过的测试。

| 场景 | 必须观察到的结果 |
| --- | --- |
| RPC 接受超过一个模型回合 | RPC 在预算内返回接受 ID；模型调用不占 RPC 栈 |
| 写入超时后响应丢失 | 同 requestId 读回原接受记录；不生成第二个操作 |
| 创建 Agent 成功、句柄落盘前崩溃 | 通过关联身份找回唯一 Agent；找不到时 unknown，不重创 |
| workspace 创建响应丢失 | 核对固定分支/slug/metadata；无唯一证据就阻塞 |
| send 被接受、响应丢失 | 对账原 message/turn；无法确定时不重发 |
| 回合完成、Goal 投影前崩溃 | 重启补写投影，模型只调用一次 |
| 离线时回合结束且无 terminalReceipt | TERMINAL_UNPROVEN；普通 continue 只核对，显式重试先确认停止 |
| Goal 已物化、run/投影收据未落盘 | 重放同 transition；不覆盖并发取消、不重复推进 |
| Goal A 的占槽提交未物化，Goal B 请求同一槽 | Host 屏障先重放 A；B 不能依据旧空槽启动 |
| 同 requestId 改载荷、不同 requestId 同载荷 | 前者冲突，后者分别接受；丢失创建响应可重放取得原 goalId |
| 活跃租约跨一小时 | 定期续期；其他进程不能因 TTL 过期启动第二写者 |
| 两实例指向同一 canonical stateDir | 恰一个能写；另一实例所有写型 RPC 被拒绝 |
| 取消与 create/send 同时发生 | 保存迟到句柄并确认停止；迟到回复不推进已取消 Goal |
| 插件 reload 正在实施 | 本地等待分离，不 archive；新实例观察同一会话 |
| 停止时后台 shell 尚未结束 | stopping 持续，验证和新实施都被阻止 |
| 旧 session 有 item，新 session 返回空列表 | 不清旧账本，不释放占用；无法证明时保持 unknown |
| 普通网络异常 | stale/reconnecting；不归档、不伪造失败或完成 |
| 重连、重复、乱序和 replacement | 不重复文本，不让旧 epoch/旧回合覆盖新事实；缺历史显示 gap |
| 旧 attempt/规格/HEAD 的通过记录 | 当前投影不通过；沿用 `assessment.ts` 的严格核验 |
| 模型报告 completed | 仍需客观验证与同 SHA 独立审查，不能直接标 merged |
| 多回合相同输出、无代码/产物变化 | 达阈值阻塞，不继续消耗 token |
| 多回合预算后重启 | 预算不重置；到期先停止并确认 |
| 发送接受但预算结算前崩溃 | 按 operationId 预占只转 used 一次；未知发送不退款 |
| retry 新 attempt / 显式追加预算重放 | 默认继承剩余额度；同 requestId 只追加一次 |
| 只读模式或模型不可用 | 明确阻塞，不降级权限、不换模型 |
| UI 离开、两客户端、切 Project | 只清理各自订阅；任务继续且不会串 scope |
| 观察磁盘达到配额 | 原始故障可见，新副作用停止，历史保留，既有 Agent 待核对 |
| CI 或否决窗口等待 | 释放本地执行槽；再次派发仍核对原 SHA 和政策 |
| 清理失败 | 结果不被改写，留下可重试清理记录，实施 worktree 不删除 |
| 高版本状态交给兼容回滚版本 | 版本预检先于迁移；managed 任务不走旧派发、不释放占用 |

Red 用例：在当前实现上先构造“发送响应丢失 + 重启”和“卸载等待长回合”两个失败，
再证明 A 修复，避免只测试新 schema 的字段。
Break 用例必须覆盖写入一半、重复请求、乱序事件、并发停止以及不完整分页。
单元测试用可控制的 fake Paseo 与虚拟时钟；不能用 sleep 等待真实一小时。

实施验证命令沿用现有脚本：

```bash
npm test -- server/execution server/scheduler.test.ts server/recovery.test.ts server/state
npm test -- client shared
npm run verify
```

新增测试按既有 `*.test.ts` 与 `vitest.config.mts` 目录规则命名。
真实验收使用单独 plugin ID、stateDir、测试 Project 和 worktree：
至少进行一次长回合重载、一次权限阻塞后人工处理、一次停止后确认后台工作、
一次两客户端重连和一次固定 SHA 验证/独立审查。
真实验收不向远端 push/开 PR/merge，除非用户另行明确授权；
交付副作用测试先用现有 fake Git/GitHub 集成完成。

## 14. 依赖、风险与停止条件

依赖仍为现有 Node/TypeScript、Paseo SDK 0.17.6 和已有验证/Git/GitHub 工具链。
不引入数据库、消息队列、额外云账号或新密钥。SDK 类型通过
`server/paseo-types.ts` 从插件上下文推导，避免安装编译器解析额外 devDependency。

本次已核对本地 SDK 类型和 Context7 官方资料；当前 PATH 没有可用的 Paseo CLI，
没有创建真实 Agent，也未验证 daemon 对创建/消息去重的实际保证。
设计已经把这一前提降级：对账不充分就 unknown，不把上游永久幂等作为正确性的必要条件。

最脆弱前提是 provider/宿主能够提供足以绑定实际回合、后台工作和停止的事实。
失效时仍可保留用户现场，但自动恢复/续跑必须停止，显示所缺事实；
不能靠猜测 idle 或时间戳继续执行。

停止条件：A 的未知效果与停止测试通过，B 的重连与跨 scope 测试通过，
C 的预算与无进展测试通过，并由独立会话审查同一版本。
未通过的切片不启用，已完成切片可独立保留。

## 15. 证据索引

当前项目：

- `index.server.ts`：runPrompt、澄清 claim/run、reviewer、runtime boot 与 Hook。
- `server/execution/paseo.ts`：创建与恢复、停止核验；`wait.ts`：长等待。
- `server/execution/checkpoint.ts`：句柄及经验注入；`recovery.ts`：阶段恢复计划。
- `server/scheduler.ts`：内存全局串行队列、租约、stop；`server/recovery.ts`：effects 对账。
- `server/state/store.ts`、`migration-lock.ts`：原子文件写入与迁移互斥。
- `shared/model.ts`、`project.ts`、`rpc.ts`：状态、Project 归属和已有动作接口。
- `server/verification/assessment.ts`、`LESSONS.md`：证据失效、缺项与 CAS 的既有约束。
- `docs/goal-lifecycle.md`、`docs/goal-agent-operations.md`：当前恢复和执行承诺。

外部主来源（分析日期 2026-12-03）：

- better-paseo 标题任务：
  https://github.com/RoundRedDot/better-paseo/blob/f0b9e27467cde184cc67ecfa31747f6250eaf6d3/server/tasks/title-generation.ts
- better-paseo 子代理跟随：
  https://github.com/RoundRedDot/better-paseo/blob/f0b9e27467cde184cc67ecfa31747f6250eaf6d3/server/tasks/provider-subagents.ts
- Paseo 官方 SDK timeline 文档：
  https://github.com/getpaseo/paseo/blob/main/public-docs/sdk/events.md
- Paseo 官方插件 RPC/订阅文档：
  https://paseo.sh/docs/plugins/reference
- 当前安装类型：
  `node_modules/@getpaseo/client/dist/index.d.ts`、
  `node_modules/@getpaseo/client/dist/daemon-client.d.ts`、
  `node_modules/@getpaseo/plugin/dist/rpc.d.ts`。

当前官方文档可能描述比 0.17.6 更新的 API。
例如通知 API 的文档注明 0.18 才可用，本文不把它纳入实现依赖；
0.17.6 的本地类型与隔离宿主实测优先于未固定版本的示例。

## 16. 本次设计验证记录

本次只新增本文，没有实现或安装新运行时，也没有修改分析时已存在的业务代码改动。
完成两次独立会话审查：

- 首轮发现 5 项 P1、2 项 P2：终态历史缺口、后台工作身份、跨记录提交、
  调用输入快照、请求防重与结果重放、预算记账、迁移和回滚。
- 修订后复核未发现剩余 P1；留下共享 reservation 恢复屏障与预算参与物化两个 P2，
  已在 5.4 补齐明确步骤及故障验收场景。最后两处文字修订由主会话完成，未另开第三轮审查。

已执行文档空白检查、结构/引用检查、本地 SDK 类型契约核对；
独立审查还核对了外链及原协议反例。上述检查只支持设计事实与协议分析，
不证明新控制器已实现或具有真实故障恢复能力。
Not run：产品测试、typecheck、真实 Agent、daemon 重载、后台工作停止、
迁移/回滚演练和真实交付；这些仍是对应实施切片的验收条件。
