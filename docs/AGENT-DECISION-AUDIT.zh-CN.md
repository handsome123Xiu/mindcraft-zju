# 建筑协作中的决策权审计

基线为 integrate-zzx-yrl 的 d846798。覆盖 [十个团队预设](../src/building/team-state.js#L782)、Solo 对照、Benchmark 注入和从设计到提交的主要执行路径。以下审计行号和旧版复现脚本适用于该提交。

## 当前实现

- Parallel 和 Pipeline 不再因下层未完成或可能封闭目标而拒绝放置。Router 与 Handoff 取消专属的蓝图支撑连通性否决。真实附着检查、授权范围、版本和地表保护仍生效。
- 所有放置工具可选用 `preview: true`。预检返回当前占用和最多八条 `warnings`，包括下层差异、封闭风险和当前缺少附着面。预检不模拟后续动作，当前无支撑的格子可能在同一批次稍后具备支撑。
- 带题卡验收条件的 Benchmark 允许提交部分成果。保留逐项复核、现场证据、团队表态与接力交付和版本校验。提交结果的 `machine_reported` 表示记录了机器检查结果。质量比较请使用最终现场和独立评估，勿将 `completed` 直接计为建筑合格。非基准任务保留原验收要求。
- 当前版本运行 `node scripts/test-construction-checklist.mjs` 可验证下方场景的两项预警和实际放置。用 `node scripts/test-solo-strict.mjs` 对照普通单人验收与基准部分提交。

## 原始审计

**最先要控制的是同一动作在不同预设下能否执行，以及同一世界状态能否提交。** 现有机制既可能让策略趋同，也可能人为放大组间差异。代码能证明程序介入了决策，无法单独证明哪组因此获益或范式已趋同。

## 一次相同动作的对照

令蓝图中上下两格 [0,0,0] 和 [0,1,0] 都应放石头。两格初始为空，其余位置全是石头。请求先放上格。每次重置世界，只切换执行器收到的检查函数。

| 执行器条件 | 返回 | 放置尝试次数 |
|---|---|---|
| 不注入两项检查 | completed | 1 |
| 启用 Parallel 下层检查 | blocked / lower_cell_pending | 0 |
| 启用 Pipeline 封闭检查，底格为待建目标 | blocked / would_enclose_target | 0 |

这里用模拟放置隔离决策逻辑。默认执行器可以走到 place，真实玩家能否到达这一位置仍需单独验证。实验没有启动完整团队或真实服务器。

在仓库根目录用 PowerShell 复现。

```powershell
@'
import {pendingParallelFloor} from './src/building/checklist.js'
import {executePlacement,compilePlacement,enclosedByPlacement} from './src/building/placement-actions.js'
const job={assignment:{blueprint:{blocks:[0,1].map(y=>({pos:[0,y,0],block:'stone'}))}}}
for (let mode of ['base','parallel','pipeline']) {
  let placed=false
  let w={benchmarkParallel:mode==='parallel',prepare(){},
    read:p=>p+''==='0,0,0'||(!placed&&p+''==='0,1,0')?'air':'stone',place(){placed=true}}
  w.pendingFloor=pendingParallelFloor(job,w)
  if(mode==='pipeline')w.enclosedByPlacement=p=>enclosedByPlacement(p,w.read,s=>s+''==='0,0,0')
  let r=await executePlacement(compilePlacement('place_block',{position:[0,1,0],block:'stone'}),w)
  console.log(mode,r.status,r.attempts,r.differences[0]?.reason)
}
'@ | node --input-type=module
```

## 可能影响归因的规则

| 优先级 | 生效条件与程序决定 | 哪项能力会受到影响 | 建议的对照 |
|---|---|---|---|
| 高 | [启动配置](../src/building/start.js#L104) 仅为 Parallel 基准设置 benchmarkParallel。[下层检查](../src/building/checklist.js#L15) 同时影响建议和执行。下方规划格未达标时通常阻止上格。下方为空且不可附着、上方可附着且全图找不到普通可施工格时例外 | 施工顺序、队友等待、支撑设计 | 同一预设比较现状与只提示。记录被拒坐标和当时支撑 |
| 高 | [施工工具](../src/building/tools.js#L907) 要求存在题卡验收条件、已选部件、派单人角色为 designer。[封闭检测](../src/building/placement-actions.js#L15) 阻止封住相邻待建空格的最后一面。按材料名近似判断，未计算完整可达性 | 预判封闭、返工能力 | 记录拦截后是否真的避免返工。不能推广到全部 Pipeline 会话 |
| 高 | [蓝图验证](../src/building/tools.js#L495) 对 router 派发或带 handoffStage 的任务额外执行[实体面连通检查](../src/building/tools.js#L18)，拒绝当前找不到连接路径的设计并提示如何修改 | 提前发现设计错误，也可能限制后续借助临时支撑的方案 | 分开统计设计拒绝、主动改稿和施工失败。保留工地边界保护 |
| 高 | [finish 分支](../src/building/loop-agent.js#L642) 对无团队任务强制无差异且部件通过。Solo、接力上下文和 router 角色还要求非空计划全部完成。接力另查汇总蓝图、差异、加载和需求复核。其他团队仍受权限、复核及运行时表态约束 | 是否知道何时结束、完成率、耗时 | 单列首次请求结束、程序允许结束、统一外部质量分。不能用 finish 返回值直接比较建筑质量 |
| 中 | [覆盖事件](../src/building/team-runtime.js#L244) 按原作者、时间和范围筛出被队友改写的位置。[清单](../src/building/checklist.js#L11) 和[局部检查](../src/building/tools.js#L329) 排除这些格 | 程序消解部分返修冲突。重叠越多，影响可能越大 | 保留防循环机制，另报覆盖次数、被排除格数和最终实体差异。覆盖不能直接计作协商成功 |
| 中 | [inspect_part](../src/building/checklist.js#L226) 给出具体动作、支撑部件和移动恢复提示。Agent 可选择是否执行 | 规划、纠错策略可能趋同 | 区分看到建议、采纳建议、自主提出动作。可对照仅返回差异的版本 |
| 中 | [批量放置](../src/building/placement-actions.js#L75) 按高度排序、寻找可执行格。预检有非缺失差异时整批返回，实际放置失败时中断 | 动作粒度决定受阻范围，批内顺序由程序决定 | 按批量大小统计未尝试格数，区分 Agent 主动放弃和执行器中止 |

## 十种预设的解释边界

下表以默认角色为准。配置可能覆盖权限。实验记录应保存生效的 spec、题卡与提示词。提示词规定的流程仍可能被模型偏离，程序拒绝才构成强制限制。

| 预设及源码 | 组织设计和额外干预 | 分析时避免的误读 |
|---|---|---|
| [Centralized](../src/building/team-state.js#L497) | 入口与执行者分工，委托范围受运行时约束 | 权限集中程度与实际派单质量分开统计 |
| [Peers](../src/building/team-state.js#L513) | 全连接协商，配置一致同意，默认入口有最终提交权 | 不宜用提交者数量衡量平等性 |
| [Pipeline](../src/building/team-state.js#L546) | 三角色分工。基准另设[单工单](../benchmark/driver.js#L52)，[运行时](../src/building/team-runtime.js#L621) 限制并行分区与分享，并检查[派单](../src/building/team-runtime.js#L1022) | 单工单不能归因于设计者主动选择 |
| [Parallel](../src/building/team-state.js#L581) | 入口可调用分区工具，成员禁设计和转派。另有基准下层限制 | 区分调用分区工具、手工划分与执行器拦截 |
| [Router](../src/building/team-state.js#L703) | 路由者与执行者分工，基准[提示串行派工](../benchmark/driver.js#L85)，另有支撑与计划检查 | 串行行为需结合指令解释 |
| [Handoff](../src/building/team-state.js#L603) | 接力交付。[T05](../benchmark/driver.js#L65) 给定分区和三棒安排，[运行时](../src/building/team-runtime.js#L942) 处理分区和棒次 | 区分预设棒数、成员选择接手人及局部方案 |
| [Competitive](../src/building/team-state.js#L730) | 候选设计与选案。特定园区布局[提示共用工位和完整草案](../benchmark/driver.js#L89) | 分开评估候选质量、胜者选择与正式作品 |
| [Voting](../src/building/team-state.js#L757) | 默认一位 Lead 和七位投票者，派工权集中 | 比较协商成本时控制人数，不能凭预设名推断实际票决过程 |
| [Blackboard](../src/building/team-state.js#L619) | 设计成员通过黑板协同，施工者禁设计和派工 | 施工集中由权限决定，观察提案、修改和采纳更有意义 |
| [Swarm](../src/building/team-state.js#L640) | 入口有工具白名单，负责传令和派地。独立蓝图基准有原点时[提示相同工地](../benchmark/driver.js#L94) | 分开统计空间重叠、覆盖处理和自主避让 |

## 建议的验证顺序

1. 先对齐观测口径。相同题卡、模型、资源预算和世界初态下，保存首次 finish 时的快照、被拒原因与最终世界。单列成员数和工位差异。外部评分不回传给 Agent。
2. 在同一预设内逐项比较硬拦截、提示和无策略提示。先测下层与封闭规则，再测设计预检。权限、物理条件、地表和施工边界始终保持一致。重复多轮，报告拦截率、返工量和外部质量分的分布。
3. 若要比较范式，先确认同一工具条件下差异仍存在。另保留原版预设作为完整系统对照。没有实际多轮数据前，不据此给范式排名。

本轮另运行 scripts 下的 test-team-presets、test-unified-mechanics、test-solo-strict、test-parallel-building、test-peers-consensus、test-coordinator-waiting、test-team-runtime、test-decision-context 共八个 .mjs 脚本，全部通过。测试验证已有行为，未覆盖全部前端配置、实际模型选择或真实游戏物理。
