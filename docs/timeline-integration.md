# 逐影 AI 自动剪辑与编辑器对接

**状态：v1 评审草案，待两条开发线共同确认。** 本文用于约定多素材时间轴和 AI 草稿的交接方式。现有工作台仍以单视频项目为主。文中的接口名称和数据结构是提案。

## 两条开发线的交接点

| 开发线 | 负责内容 |
| --- | --- |
| 编辑器 | 素材导入与素材库、视频和音频轨道、时间轴编辑、项目保存与恢复、预览和导出。用户手动编辑和应用 AI 草稿都走同一个时间轴加载入口。 |
| AI 自动剪辑 | 读取已入库视频和用户剪辑意图，识别候选、选段和编排，生成可编辑时间轴。AI 草稿可携带推荐依据、置信度和确认状态。 |
| 双方 | 共同维护时间轴格式、效果语义、校验规则和示例。新增字段或改变时间语义前，先更新契约和示例。 |

## 时间轴结构

| 对象 | v1 字段与约定 |
| --- | --- |
| 素材 | `id`、`kind`（`video` 或 `audio`）、`duration_ms`。项目负责保存实际文件位置和访问权限。一个素材可以被多个片段引用，已存在的 ID 不随改名或排序变化。 |
| 轨道 | `id`、`kind`、`clips`。首轮联调覆盖一条视频轨和一条音频轨。视频轨可保留原声，BGM 作为音频轨上的普通片段，音量为 `gain`（0–1，默认 1）。 |
| 片段 | `id`、`asset_id`、`source_in_ms`、`source_out_ms`、`timeline_start_ms`，可带 `title`、`gain`、`speed`、`speed_segments`、`catch_highlight`。片段 ID 保持稳定，与素材 ID 独立。片段和轨道类型相符，原片范围必须落在素材时长内。 |
| 转场 | `left_clip_id`、`right_clip_id`、`effect`、`duration_ms`。首轮以直接切换和短叠化为目标。直接切换可省略转场记录。首轮音频轨不使用转场。 |
| 推荐说明 | 可选字段 `recommendation`，包含 `reason`、`status`（`candidate` 或 `confirmed`）、`confidence`（有可解释分数时填 0–1，其余省略）。这些信息不参与渲染。 |

### 时间和效果

- 时间位置统一用**整数毫秒**，区间包含起点、排除终点。素材时间从各自的文件起点计算。成片时间从项目时间轴起点计算。
- `speed` 默认 1。可选的 `speed_segments` 包含 `source_in_ms`、`source_out_ms`、`rate`，按素材顺序连续覆盖整个片段。有效倍速为 `speed × rate`，没有分段时使用 `speed`。先累加各子段的「素材长度 ÷ 有效倍速」，再四舍五入到整数毫秒。片段结束位置由起点和计算时长得出。预览与导出使用同一时间映射。帧率与编码时间基的取整留在渲染阶段。
- `catch_highlight` 表示镜头推进，包含 `kind`（`sky` 或 `layout`）、素材时间 `impact_ms`、归一化推进中心 `x/y`（左上角为 0,0）和 `zoom`。触盘必须在片段范围内。慢放由 `speed_segments` 表达，避免同一个触盘点被两套规则重复变速。现有工作台用触盘参数派生变速，迁移时可把派生结果转换成这里的显式区间。
- 推进沿用当前效果曲线。从触盘前 460 毫秒到前 120 毫秒平滑推近，保持到触盘后 180 毫秒，再于触盘后 460 毫秒拉回。裁切窗口限制在原画面内。
- 同一视频轨的短叠化是相邻两段在成片时间上真实交叠。后一段起点等于前一段结束减去叠化时长，时长不能超过两段成片时长中较短者的一半。BGM 播放位置取决于成片时间。片段移动后如果原转场关系失效，由编辑操作清除它或重新建立有效交叠。
- 时间轴按各轨最后一个片段的最晚结束位置确定总长。视频轨留空处显示黑画面，音频轨留空处静音。
- 拖动片段时只改 `timeline_start_ms`。裁剪时重新计算变速区间，触盘点被裁掉时清除推进效果。更换来源时，重新校验素材范围并清除旧素材绑定的推进、分段变速和推荐说明，除非用户显式重新映射。

## AI 生成与应用

1. 编辑器向 AI 提交 `schema_version`、`project_id`、`base_revision`、当前素材清单和用户意图。生成过程只读取项目素材。协议首轮可用项目内函数实现，是否封装为 HTTP 由双方确认。
2. AI 返回 `draft_id`、同一 `project_id` 与 `base_revision`，以及一套编辑器可加载的完整 `timeline`。AI 只引用项目已有素材，只输出双方确认已支持预览、编辑和导出的效果。无候选、失败或取消时返回明确状态，保留原时间轴。
3. 编辑器校验素材引用、时间范围和效果兼容性，再让用户确认应用。应用前比较当前项目版本。版本变化时，保留当前编辑，重新生成或由用户明确确认采用旧草稿。用户采纳后，片段进入普通轨道，可继续编辑、保存、恢复和导出。

## 并行开发与共同验收

双方在 PR 中先确认时间单位、素材和片段 ID、支持的效果，以及草稿应用时的版本处理。确认后从同一版本同步。编辑器分支可先用 [AI 草稿示例](timeline-integration-example.json) 实现加载与编辑。AI 分支按同一结构产出草稿，尽早用一份真实输出联调。示例中的素材 ID 和时长用于测试，联调时替换为已入库文件。

1. 导入两段源视频和一首 BGM，生成草稿并应用。工作台显示两个视频片段和一个音频片段，其中一个视频片段带 Sky 推进慢放。
2. 将 Sky 片段从成片第 3 秒拖到第 5 秒。它的素材仍是 `match_a`，触盘点仍是原片第 106.6 秒。推进和慢放跟着片段一起移动。
3. 把另一个视频片段换为项目内已入库素材，保存并重新打开，确认素材引用、片段位置、变速和配乐恢复正确。
4. 导出并核对 Sky 推近、触盘慢放和 BGM。另用同一份示例验证短叠化的交叠计算。生成期间修改一次项目，确认版本不匹配时当前编辑仍可保留。

现有实现参考 [分段速度](../app/speed.py)、[转场与导出](../app/media.py)、[AI 候选计划](../app/highlights.py) 和 [接盘标记](../app/static/catch-highlight.js)。

## 多素材视频草稿联调

[时间轴模块](../app/timeline.py) 提供 `generate_draft` 和 `render_draft`。生成时可传入已复核的接盘标记及对应的显式变速区间。人物运动推荐保留候选状态，模型分数用于排序。生成和导出入口也可以从仓库根目录运行。

```powershell
python -m app.timeline generate media-bindings.json highlights.timeline.json --project-id demo
python -m app.timeline render media-bindings.json highlights.timeline.json highlights.mp4
```

`media-bindings.json` 是素材 ID 到本地文件的映射，例如 `{"match_1":"素材/视频/1.mp4","match_2":"素材/视频/2.mp4"}`。相对路径以绑定文件所在目录为准。编辑草稿中的片段、位置或叠化后，使用同一条导出命令。当前入口支持单条视频轨、原声、时间轴留空、短叠化、分段变速及接盘推进。网页加载和编辑入口由编辑器分支接入。

本地 NanoDet Demo 会给动作候选生成 `focus_highlight`，复用接盘推进曲线。这个扩展包含 `impact_ms`（效果中心的素材时间）、`x/y` 和 `zoom`，与 `catch_highlight` 二选一。局部慢放仍由 `speed_segments` 表达。飞盘邻近和人物运动峰值用于自动定位效果，动作与控盘维持候选状态。编辑器接入此扩展时应随片段保存、恢复及导出这些参数。

## 外部视觉复核

[百炼复核模块](../app/visual_review.py) 提供后端调用入口 `QwenReviewer.review(source, start_ms, end_ms, source_size=(width, height))`。它每 250 毫秒抽一张画面，最多 24 张，只发送当前候选的画面和时间戳。模型返回动作、控盘、接近触盘的图片编号和接盘者方框。程序自己将编号映射到原片毫秒，触盘位置的精度受抽帧间隔影响。

本机可以在仓库根目录的 `.env` 写一行 `DASHSCOPE_API_KEY=你的百炼Key`，保存后程序会自动读取。该文件已被 Git 忽略。也可以设置 `ZHUYING_REVIEW_MODEL` 指定百炼已开通的多图视觉模型，默认是 `qwen3-vl-plus`。部署时优先使用后端服务环境变量或密钥管理器，进程环境变量优先于本地文件。

百炼控制台显示业务空间专属地址时，将「按量付费 Base URL」中的 OpenAI 兼容地址填到 `DASHSCOPE_BASE_URL`，保留末尾的 `/compatible-mode/v1`。程序会自动补上 `/chat/completions`。

```powershell
python -m scripts.local_highlight_demo '素材/视频/1.mp4' --review-api qwen --check-api
python -m scripts.local_highlight_demo '素材/视频/1.mp4' '素材/视频/2.mp4' --review-api qwen --output 'runtime-logs/qwen-review'
```

`api-comparison.csv` 的 `selected` 是本地复核的选择，`api_selected` 是经过外部复核及本地定位校验后的出片选择。外部模型认为接住的 Sky 或 Layout 先经 NanoDet 定位校验。触盘附近的人物框必须和模型框唯一匹配，且前后各两帧都能关联到相同目标。通过后用本地检测框计算推进位置，慢放仍以 API 提议的帧为中心。此检查验证人物位置的一致性，接盘动作和控盘仍是外部模型的判断。

报告的 `api_location_check` 记录校验结果。框未匹配、人员混淆或缺少前后帧时，候选留在报告中待确认。接口失败也会记录到对应窗口。若本轮没有入选片段，仍会生成对照报告。建议不同运行使用不同输出目录。网页的自动剪辑入口需调用同一复核模块并应用生成的多素材轨道。

其他兼容 OpenAI Chat Completions 的视觉接口可以用 `--review-api compatible`。在后端设置三个变量。模型需要支持单次请求中的多张 Base64 JPEG，最多 24 张，并在 `choices[0].message.content` 中返回文本。使用不同请求协议的供应商可以实现相同的 `review` 方法并返回同样的复核结果。

| 后端环境变量 | 配置 |
| --- | --- |
| `ZHUYING_REVIEW_API_URL` | 供应商完整的 HTTPS 请求地址，包含 `/chat/completions` |
| `ZHUYING_REVIEW_MODEL` | 供应商的多图视觉模型 ID |
| `ZHUYING_REVIEW_API_KEY` | 该供应商的 API Key |

### 视觉 Agent 实验入口

当前单素材工作台的「视觉 Agent 找片」为独立入口。选定识别类型后，`POST /api/projects/{id}/catch-agent/search` 提交原片扫描任务。`GET` 同一路径返回进度、候选和失败区间，`POST /api/projects/{id}/catch-agent/cancel` 停止发送后续区间。初筛使用重叠的 10 秒窗口，每 8 秒起一个窗口，抽帧时间以解码得到的素材时间戳为准。近似触盘时间只作定位线索。同一触盘附近的重复结果合并。

用户可编辑候选起止时间、改动作类型或补片。`POST /api/projects/{id}/catch-agent/focus` 只处理用户指定的候选。解析密集原片帧得到触盘点和接盘者位置后，另用接盘者附近的局部画面复核落地控盘。通过时返回推进慢放，否则保留待确认状态。待确认片段可按原速、原构图加入时间轴。成功后按普通片段保存，用户可重新设置触盘时间、慢放、推进倍率和固定推进中心。现有片段不会被 Agent 替换。

这个入口对当前网页的 `catch_highlight` 增加可选 `track` 和慢放参数。`track` 里的 `time` 是原片秒数，`x/y` 是归一化焦点中心。`slow_before`、`slow_after` 是相对 `impact` 的秒数，`slow_rate` 是这一段的相对倍速。浏览器预览和 FFmpeg 导出都按原片时间在多个焦点间插值。将该能力移植到多素材时间轴时，焦点时间需要在接口边界转换为毫秒，慢放由 `speed_segments` 表达。

| `.env` 中的变量 | 视觉 Agent 用途 |
| --- | --- |
| `DASHSCOPE_API_KEY`、`DASHSCOPE_BASE_URL` | 沿用百炼后端配置，网页默认使用百炼 |
| `ZHUYING_QWEN_VISION_MODEL` | 可选，单独指定 Agent 视觉模型，默认沿用百炼复核模型 |
| `ARK_API_KEY`、`ZHUYING_ARK_VISION_MODEL` | 在火山方舟开通多图理解后，填写 API Key 和模型 ID 或推理接入点 ID |

网页将选中的原片画面发到用户选定的视觉服务，精定位也使用同一选择。密钥由后端读取。两阶段均使用带帧号的多图输入，便于将模型返回的编号还原到实际素材时间。对测试片优先使用本地网页走真实上传、找片、入轨、保存与导出，精度报告分别记录原片扫描覆盖和已给候选内的定位表现。
