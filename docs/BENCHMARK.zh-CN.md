# 沙漠建筑 Benchmark

在 Minecraft Java 1.21.6 沙漠超平坦专用世界中，比较六道建筑任务与十种多 Agent 协作范式。通过团队控制台的 Benchmark 页面运行，CLI 和前端共用任务、分区、评分与导出逻辑。

## 启动

使用项目支持的 Node.js 22。在沙漠专用世界开放 LAN 并允许命令，确保 BenchObserver 能执行传送、切换模式和清场命令。

    npm run console

浏览器打开 http://127.0.0.1:8787/benchmark 。填入 Minecraft 端口与沙面中心坐标。施工 Profile 统一作用于全队。评分由裁判 agent 完成，必须选择支持图片输入的 Judge Profile；未配置或选择延后时，试验保留冻结证据等待补评，不产生分数。

阿里云视觉 Judge 可从 `profiles/qwen3-vl-plus-judge.example.json` 复制为本地的 `profiles/qwen3-vl-plus-judge.json`。有专属兼容接口时在本地 Profile 填写 `model.url`。`DASHSCOPE_API_KEY` 从环境变量或本地 `keys.json` 读取。

CLI

    npm run benchmark -- run /path/to/config.json
    npm run benchmark -- resume batch-ID
    npm run benchmark -- export batch-ID

试跑配置示例

    {
      "tasks": ["T01"],
      "presets": ["pipeline"],
      "profile": "profiles/deepseek-flash.json",
      "port": 25576,
      "origin": [128, -61, 128],
      "repeats": 1,
      "budget": { "seconds": 1800 },
      "confirmReset": true,
      "deferJudge": true
    }

布场先检查玩家和来源不明的占用，默认只清理允许的自然植物。仅在确认待布场范围为专用且未施工的地图时，可通过 allowGeneratedStructures 授权移除其余自然生成方块并补平沙面。Minecraft 无法单凭方块的类型证明它是否来自世界生成。跨界结构会暂停布场。场地和清理证据保存在 clearance.json。

## 任务与结果

任务为 T01–T06，十个范式各占一座公园。每座公园按两列三排布置六个任务，两个金字塔在第一排，展位之间共用一格地板分隔线。同一任务在每个范式的施工范围和原点规则一致。选择子集、执行乱序和失败不会移动同批其他展位。

每次试验只使用一个工位并提交一件作品。Competitive 的两位候选根据同一工位和原点独立提交完整草案，入口择优后由胜者按锁定蓝图施工。Parallel 由入口发布一份共享蓝图，在同一工位内按 X/Z 分区并行完成。Swarm 的成员在同一工位为同一件作品分别提交和施工局部蓝图。T05 的三座雕塑是同一件组合作品。

施工只收到自然语言题卡、尺寸和工位。蓝图由 Agent 生成：共享蓝图不是前置，有设计权限的成员可以自行发布局部蓝图并施工自己的部分（流水线的施工成员和并行施工的施工成员没有设计权限，按设计者发布的共享蓝图建造；竞争择优的候选只提交草案，择优后只有胜者施工）；蓝图与现场或队友方块冲突时直接覆盖，被覆盖的格子标记为 superseded。验收由持有 finishGate 的成员判断整体建筑是否可接受后提交 finish，不再要求现场与蓝图零差异；验收权按范式的角色给默认值（流水线只有验收成员，接力与群体协作全员持有，其余由入口持有），所有持有者都提交后试验才算完成。

完成度采用混合验收（`hybrid-completion-v1`）。程序根据冻结现场和施工前基线检查尺寸、材料、支承、净空、边界及路线。Mineflayer 以非飞行方式实走规划路线，实走记录须与现场签名一致。缺少必要实走数据的条目保留为待补验。程序已有确定结论时，模型不能改分。

T01、T06 的完成度全部按程序验收。通过必要的客观条件后，视觉 Judge 只评 T02 的卧姿与构件形态、收口，T03 的守卫造型、发光带和南侧可见性，T04 的主题与承诺构件表现，T05 各子区的雕像辨识度。美学沿用独立的 ArtiMuse 八项观察和整体分。每项的 `source` 记录 `rules`、`walking` 或 `vision`，原有权重与综合分公式不变。比较不同批次时应统一评分版本。

未配置 Judge 或选择延后评分时，试验保留冻结证据并进入 judge_pending，不产生分数。

结果目录为 results/benchmark-v2。保留题卡、现场、步行、图像、用量和评审原始输出，可导出 P、A、S、时间、token、成本、MVPTP 和分层汇总。参考价按模型匹配，缓存字段缺测时该口径成本留空，可在试验前统一选择全输入未命中价估算。历史试验保存在原目录中。

运行 npm run test:benchmark 验证矩阵、题卡、沙地规则、视觉接口格式、冻结现场评分和导出。范式机制本身（局部蓝图、覆盖、接力交接、finish 表态与超时兜底）由 `npm run test:team` 中的 `test-unified-mechanics.mjs` 端到端覆盖，使用脚本模型和模拟世界，不需要 Minecraft。
