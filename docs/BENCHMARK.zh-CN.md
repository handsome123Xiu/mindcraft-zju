# 沙漠建筑 Benchmark

在 Minecraft Java 1.21.6 沙漠超平坦专用世界中，比较六道建筑任务与十种多 Agent 协作范式。通过团队控制台的 Benchmark 页面运行，CLI 和前端共用任务、分区、评分与导出逻辑。

## 启动

使用项目支持的 Node.js 22。在沙漠专用世界开放 LAN 并允许命令，确保 BenchObserver 能执行传送、切换模式和清场命令。

    npm run console

浏览器打开 http://127.0.0.1:8787/benchmark 。填入 Minecraft 端口与沙面中心坐标。施工 Profile 统一作用于全队。视觉 Judge 选择支持图片输入的 Profile；未配置时，严格题可直接评分，其他题保留冻结证据等待补评。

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

任务按 T01–T07 排列，范式依次为 pipeline、centralized、router、competitive、voting、debating、handoff、blackboard、swarm。每个试验格 96×96，间隔 8 格。矩阵坐标按完整 7×9 排列，选择子集、执行乱序和失败不会移动同批其它试验格。

施工只收到自然语言题卡、尺寸和工位。蓝图由 Agent 生成。T01 按现场尺寸、材料、数量和实际登顶规则验收；其他题使用现场规则与必要的图像完成度检查。美学请求独立，按 ArtiMuse 改写的八项观察和一个整体分执行。自动画面从冻结世界以固定镜头渲染 Minecraft 方块模型与纹理。图像渲染失败时保留方块预览，待合格图像可用再评美学。步行证据来自 Mineflayer 以非飞行方式在冻结现场走通路径。

结果目录为 results/benchmark-v2。保留题卡、现场、步行、图像、用量和评审原始输出，可导出 P、A、S、时间、token、成本、MVPTP 和分层汇总。参考价按模型匹配，缓存字段缺测时该口径成本留空，可在试验前统一选择全输入未命中价估算。历史试验保存在原目录中。

运行 npm run test:benchmark 验证矩阵、题卡、沙地规则、视觉接口格式、冻结现场评分和导出。
