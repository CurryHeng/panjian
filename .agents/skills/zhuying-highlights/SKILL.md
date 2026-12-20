---
name: zhuying-highlights
description: 在逐影仓库开发、排查或评测飞盘 Sky 和 Layout 预选、接盘人定位、推进慢放、AI 可编辑时间轴及其网页预览与导出。用于查漏选、误选、放大错人、触盘不同步和模型对照。
---

# 逐影接盘高光

从仓库根目录运行。先看 AGENTS.md 和 git status，区分本次工作的层级。以产品实际调用路径为准，单独的演示脚本只能证明演示路径跑通。

## 找片与确认

- Sky 按逐影的定义为主动起跳、离地触盘且落地后仍控盘。Layout 为主动飞扑伸展接盘，落地后仍控盘。核对来盘、触盘、落地后的连续画面。跑动腾空、举手、弯腰、扑空和争抢后盘仍飞走都不足以确认。遮挡或缺少后续画面标待确认。
- 查看 app/catch_search.py 的 find_candidates 和 app/main.py 的 catch-candidates。NanoDet 的人框运动、MediaPipe 的姿态是候选线索。预选在本机进行，优先覆盖，保留单模型备选。共荐只说明窗口重叠，不能证明两者都判定接住。
- 用户预览、改类型、勾选后才继续剪辑。检查 app/static/catch-search.js 到 catch-focus 的调用。区分端侧定位和按需外部定位。只允许所选窗口按用户选择送审，密钥留在后端。模型不确定、报错或无人物位置时保留选择，允许重试或手动定位。不要用 GPT 在对话里挑好的时间点冒充软件识别。
- 研究草稿和验收时参考 [OpenChatCut 调研](../../../docs/openchatcut-study.md)。核实当前路径是否真的调用 app/subject_tracking.py，人物框连续匹配也不能证明是接盘人。

## 生成与验收

1. 已确认高光同时包含接盘人推进和触盘慢放。定位失败保留待处理项，别用最大运动者或画面中心强行出片。比较触盘前、触盘帧、落地后的原片与成片，检查手、盘、接盘者是否仍在画面，避免突然切到防守者。相邻高光用工作台支持的过渡，避开触盘点。
2. 网页 Clip 使用原片秒数和 catch_highlight.impact，前后各留至少 0.5 秒。app/speed.py 与 app/static/catch-highlight.js 派生五段速度，当前相对倍率为 1、0.65、0.3、0.65、1，不再叠加 speed_plan。按当前实现检查推进起止和触盘保持。
3. 多素材按 [时间轴契约](../../../docs/timeline-integration.md) 和 app/timeline.py 生成可编辑草稿。使用稳定资产和片段 ID、原片 impact_ms、显式 speed_segments、成片 timeline_start_ms。仅在边界转换秒与毫秒。移动时保留原片触盘点，裁掉触盘或换素材时清除失效效果。保护用户已有编辑，核对草稿版本与应用范围。
4. 改动识别算法时，用下方固定集对照改前和改后。相关改动运行 python -m pytest tests -q。涉及交互则按 AGENTS.md 实测导入、预览、勾选、加入普通轨道、修改、保存重开、播放混剪与导出。技术质检、动作确认、构图和时间误差分别报告。用户给定的时长限制按成片计，不能用素材长度代替。

## 固定集回归

从根目录运行以下命令。脚本只调用本机预选，已存在的文件不会被覆盖。

```powershell
python -X utf8 .agents/skills/zhuying-highlights/scripts/check.py --run runtime-logs/before.json
python -X utf8 .agents/skills/zhuying-highlights/scripts/check.py --run runtime-logs/after.json --baseline runtime-logs/before.json
```

只核对已有窗口时用 --read 代替 --run，例如 runtime-logs/sky-expanded/dual-search.json。默认素材在 素材/视频，可用 --videos 指定目录。只比较同一批素材和标签，缺素材时明确列出未测项。历史窗口无指纹时需自行核对来源。

固定集仅含部分已核对的 Sky 和一段 Layout 探索素材。Layout 正例需连续帧确认后再写入 cases.json。按动作分别报告窗口覆盖、类型命中、首屏共荐、候选数和时间覆盖占比。不能把窗口数当事件数，或把部分标注当全片召回率。比较初筛模型时各自单列，双模型另列。比较定位时固定同一窗口，分别统计无定位、触盘误差、错人和裁手裁盘，列明缓存、新请求与样本选择偏差。
