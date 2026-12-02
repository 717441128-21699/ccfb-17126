# 琵琶轮指教练（Pipa Lunzhi Coach）

把一段琵琶轮指录音切成每一下弹奏，按“食 → 中 → 无名 → 小 → 拇”的整串轮换顺序
把每一下归属到具体手指，标出漏指位置并接回顺序，最后给出每根手指的力量、
间隔匀度与整串速度变化的练习报告。纯本地 TypeScript 应用，音频不上传。

## 四块页面（对应需求）

1. **导入录音**：拖拽/选择任意浏览器可解码音频（WAV/MP3/M4A/OGG…），或一键载入
   内置合成示例（带真值答案），也可直接选用 `test-fixtures/corpus/test/` 里自造的
   带答案 WAV。
2. **起音切割**：波形 + 起音标记 + 缩放 + 播放头 + 弹奏点表。检测跑在
   **AudioWorklet**（`public/worklets/onset-worklet.js`，由 `scripts/build-worklet.mjs`
   用 esbuild 把 `src/core/dsp.ts` 打包进去，与 Node 评测共用同一检测核）。
3. **手指归属**：五指泳道（圆点大小=攻击能量，空心菱形=推断漏指）、按时间排列的
   轮换顺序链（含“漏·X”缺口块与换弦分隔）、每串 τ/相位/弦频、选中点详情。
   特征提取与 Viterbi 推断跑在 **Web Worker**（`src/finger/finger-worker.ts`，
   Vite 原生 `new Worker(new URL(...))` 打包）。
4. **练习报告**：总览指标、每指力量/落点间隔/CV 卡片与中文建议、速度曲线与趋势、
   漏指与换弦清单、复制诊断文本、导出 JSON。

## 快速开始

```bash
npm install
npm run dev        # 开发（自动先打包 AudioWorklet），打开 http://127.0.0.1:5173
# 或生产构建后预览
npm run build      # 打包 worklet + tsc 类型检查 + vite build
npm run preview    # http://127.0.0.1:4173
```

浏览器验证（本机装有 Microsoft Edge 时）：

```bash
npm run build && npm run preview &   # 另开终端
npm run smoke                        # Playwright Core 驱动 Edge 跑端到端冒烟
npm run shots                        # 截取四个页面截图到 test-fixtures/
```

`scripts/browser-smoke.mjs` 会真实点击“内置合成示例”、校验 AudioWorklet 徽章、
表格/色块/画布/报告卡渲染、再上传一个语料 WAV 走文件链路，并检查页面错误与
控制台 error。最近一次运行：全部断言通过、零页面错误、零控制台错误。

## 测试与验收（题目指标）

```bash
npm test          # 8 项单元/集成测试（FFT、WAV 往返、合成真值、τ 消歧、
                  #   端到端示例归属≥90%、漏指定位、换弦不误报、120s<3s）
npm run gen       # 造全部合成语料（WAV + 每录音 .truth.json + manifest）
npm run train     # 用训练集真值对齐训练五指高斯模型，写出
                  #   src/finger/finger-model.generated.ts（应用 Worker 直接引用）
npm run evaluate  # 端到端验收：训练→held-out 测试集全指标→120s 计时→
                  #   写 test-fixtures/eval-report.json，门槛不过退出码 1
npm run check     # test + evaluate + build 一条龙
```

最近一次 `npm run evaluate`（确定性种子，可复现）在 20 个 held-out 合成录音、
1567 下带答案弹奏、31 处注入漏指、19 处段间边界上的结果：

| 指标 | 实测 | 题目要求 |
| --- | --- | --- |
| 检测到的弹奏点上的五指归属正确率（严格口径） | **93.58%**（1297/1386） | ≥ 90% |
| 联合覆盖（检测点 + 轮换网格缺口预测，对每一下真值） | 90.94%（1425/1567） | ≥ 90% |
| 起音检测 F1（P 92.5% / R 88.4%） | 90.44% | 不漏不多（工程目标） |
| 注入漏指召回 / 漏指手指正确 | **100%（31/31）/ 87.1%** | 标出漏在哪里并接回 |
| 换弦/分段边界召回、边界附近误报漏指 | **100%（19/19）**、仅 5 处邻近 | 换弦不能当成漏指 |
| 120.7s 录音端到端中位耗时（Node 流水线） | **≈1.2–1.3s** | < 3s |
| 浏览器内 Worker 分析示例（约 7.5s 音频/71 下） | ≈110ms | — |

含 40ms 相邻间隔 + 强余音的极速案例 `test-fast40-changeString`、慢速 120ms
案例、四弦逐段换弦 + 渐快案例、同弦两段停顿 + 两处漏指 + 渐慢案例均在语料中。

## 测试语料是怎么自己造的

`src/synth/pipaSynth.ts` 用 Karplus-Strong 拨弦模型合成琵琶四根弦
（A2 110 / D3 146.83 / E3 164.81 / A3 220 Hz），每个手指有独立的
力量倍率、KS 环路亮度、指甲噪声强度/截止频率、系统性时间偏差与抖动。
调度层支持：

- 槽间隔 τ 在 **38–120ms** 间变化（40ms 极限工况显式覆盖，即每秒 25 下）；
- 段内速度漂移（渐快/渐慢 ±22%）与周期性波动；
- 每段随机起始轮换相位（不一定从食指开始）；
- 任意槽位**注入漏指**（不发声但写入 `truth.missing`，含期望时刻与应属手指）；
- 段间 0.5–1.05s 停顿，可换弦或同弦分段（用于检验“换弦≠漏指”）；
- 固定随机种子（mulberry32），逐下时间/手指/弦/力度全部写入 `.truth.json`。

语料划分：`train/` 22 个（14 随机 + 8 个与验收同难度的硬案例，1711 下）、
`test/` 20 个（4 个手工极端组合 + 16 个随机 held-out，1567 下）、
`bench/bench-120s.wav`（120.7s、1554 下、12 处漏指、4 段换弦）。
评测从磁盘 WAV 走真实解码路径，与浏览器导入文件同链路。

## 算法要点

- **起音检测 `src/core/dsp.ts`**：512 采样窗 / 128 跳（@44.1k ≈ 2.9ms），
  新颖度 = 对数 RMS 能量突变（参考尺度归一）+ log 压缩谱通量（高频加权）+
  帧内 256/64 短能量包络最大跳变；librosa 式“邻域局部最大 + 局部均值+δ +
  最小间隔 26ms”拾取；再用 256/64 短能量包络把时刻细化到约 1.5ms。
  `StreamingOnsetDetector` 增量成帧、延迟确认，复杂度 O(帧数×窗长)，
  AudioWorklet 与 Node 评测共用，保证两条路径口径一致。
- **手指特征 `src/finger/features.ts`**：FFT 自相关估 F0（2048 点 FFT 逆变换
  自相关 + 抛物线插值）；音高归一化的谐波倾斜、高阶谐波能量比、起音宽带噪声占比、
  质心/F0、滚降/F0、攻击锐度、频段比、余音谐波倾斜等 12 维；录音内中位+MAD
  稳健标准化，消除电平与“弹哪根弦”的影响。
- **整串轮换推断 `src/finger/sequence.ts`**：
  - 按大间隔（>max(0.4s, 3τ)）或显著音高跳变（>0.13 oct 且间隔足够）分段，
    段间是换弦/停顿，绝不产生漏指；
  - τ 网格搜索对“IOI 是 τ 整数倍”加漏槽代价，消除把 120ms 错选成 60ms 的倍频歧义；
  - 每段在 **(5 手指 × 9 速度格)** 状态上做 Viterbi：转移用 `d=前向槽距`
    （d=1 正常相邻，d>1 即跳过 d-1 个漏指槽），时间代价按 `d·τ_bin` 校验，
    漏槽先验惩罚，速度格平滑；发射为五指对角高斯对数似然（权重 0.5，让轮换/时间
    结构主导）；
  - 回溯后用声学模型对 5 个全局相位整体重锚，再用归属路径对模型做收缩自适应
    （Viterbi 训练，2 轮）；
  - 每个 d>1 转移生成 `GapEvent`（漏掉的手指 = 槽号 mod 5、插值时刻），
    后续归属自动接回轮换链。
- **模型 `src/finger/model.ts`**：训练集真值对齐特征拟合每指对角高斯
  （方差下限 0.22 + 先验平滑），序列层另带收缩自适应以适配个体习惯偏移。
- **报告 `src/report/stats.ts`**：每指平均相对力量/力量偏差、落点间隔均值与 CV、
  同指周期 CV、按活跃区间三等分的速度趋势、0.5s 桶速度曲线、中文诊断与建议。

## 目录

```
src/
  core/types.ts          共享类型（手指元数据、消息、报告结构）
  core/dsp.ts             FFT、帧分析、峰值拾取、离线/流式检测器（同构核心）
  audio/wav.ts           WAV 编解码
  audio/engine.ts         文件解码、AudioWorklet 离线检测、播放器
  audio/onset-worklet.ts AudioWorkletProcessor（esbuild 打包到 public/worklets）
  synth/pipaSynth.ts     琵琶轮指合成器 + 语料规格 + 真值
  finger/features.ts     F0 与 12 维手指声学特征
  finger/model.ts        五指高斯模型、训练、自适应、序列化
  finger/sequence.ts     分段 + τ 估计 + 速度格 Viterbi + 漏指 + 相位重锚
  finger/analyze.ts      流水线编排（Worker 与 Node 共用）
  finger/finger-worker.ts / worker-client.ts
  finger/finger-model.generated.ts  训练产物（npm run train 生成）
  report/stats.ts        统计与报告文案
  ui/charts.ts views.ts  Canvas 图表与面板渲染
  main.ts styles.css     入口与样式
scripts/
  build-worklet.mjs      esbuild 打包 worklet
  generate-corpus.ts / train-model.ts / evaluate.ts
  lib/corpus.ts lib/pipeline.ts   语料落盘、对齐、单录音全指标
  browser-smoke.mjs browser-shots.mjs
test/unit.ts             零依赖断言测试
test-fixtures/corpus/    生成的 WAV + truth.json + manifest（约 44MB）
```

## 边界与说明

- 验收指标基于**自造合成录音**（题目明确要求自己造测试数据并带答案）；合成器的
  五指音色/力量差异是可控的习惯模型。真实琵琶录音的音色分布更宽，可用
  `npm run train` 接入一批带标注的真实轮指重新拟合模型，Worker 内的收缩自适应
  也会按当前录音调整。
- 检测器对密集余音中极弱的小指音头召回约 88%（精确率 92.5%）；漏掉的真实音头
  由轮换网格以缺口预测补位（联合覆盖率 90.9%），注入式漏指召回为 100%。
- “五指音色/力量剖面随机重排”的极端跨风格对抗集违背“每根手指有稳定习惯”的
  任务前提，未纳入验收语料。
- 所有分析在浏览器本机完成；Worker 与 Worklet 均为同源打包资源，无需后端。
