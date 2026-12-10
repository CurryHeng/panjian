# 多视频智能混剪 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** 多条比赛原片自动生成一条可编辑的集锦。

**Architecture:** 单源接口继续服务旧项目。多源项目复用原分析、任务队列及混音，在选段前后增加来源校验和统一编码。

**Tech Stack:** FastAPI、原生 JavaScript、FFmpeg、pytest、Playwright。

## Global Constraints

单文件 2 GiB，目标默认 60 秒，上限 100 段。沿用现有 ID 和单源行为。每阶段更新根目录进度表并在功能分支提交。

### P1 项目来源

文件 app/multisource.py、app/main.py。接口 `validate_sources(project, clips)`。

- [x] 在 tests/test_batch.py 增加 test_sources。给双源项目提交缺失、越界或跨项目的 source_id，断言 HTTP 422。旧单源请求仍可省略字段。
- [x] 运行 `python -m pytest tests/test_batch.py -k test_sources -q`，确认现有实现未满足断言。
- [x] 按来源 ID 建表，对照原片的 duration 验证每个区间。
- [x] 复跑上述命令，确认通过后检查 `git diff --check` 并提交该阶段文件。

### P2 素材管理

文件 app/main.py。接口 `POST /api/batches、POST /api/projects/{pid}/sources`。

- [x] 在 tests/test_batch.py 增加 test_upload。同名上传两次得到不同 ID，损坏上传返回 422，删除一条后另一条可预览。
- [x] 运行 `python -m pytest tests/test_batch.py -k test_upload -q`，确认现有实现未满足断言。
- [x] 逐文件分块落盘并探测，按来源隔离缓存，删除时同步清理引用。
- [x] 复跑上述命令，确认通过后检查 `git diff --check` 并提交该阶段文件。

### P3 筛选与任务

文件 app/multisource.py、app/highlights.py、app/main.py、app/transitions.py。接口 `select_batch(sources, plans, target)`。

- [x] 在 tests/test_batch.py 增加 test_select。25、40、20 秒按 0.8、0.7、0.9 评分，60 秒目标应保留首尾。
- [x] 运行 `python -m pytest tests/test_batch.py -k test_select -q`，确认现有实现未满足断言。
- [x] 按最高模型窗口分降序试选，按来源排序计算实际交叠，保存版本 4 的计划和逐源进度。
- [x] 复跑上述命令，确认通过后检查 `git diff --check` 并提交该阶段文件。

### P4 浏览器交互

文件 app/static/index.html、app/static/batch.js、app/static/app.js、app/static/transitions.js、app/static/mix-preview.js。接口 `sourceUrl(clip)`。

- [ ] 在 tests/test_batch.py 增加 test_ui。确认多选输入、来源控件和跨源预览，禁止跨源合并。
- [ ] 运行 `python -m pytest tests/test_batch.py -k test_ui -q`，确认现有实现未满足断言。
- [ ] 扩展多源分支，预览切换等待元数据，原片时间轴只画当前来源。
- [ ] 复跑上述命令，确认通过后检查 `git diff --check` 并提交该阶段文件。

### P5 编码

文件 app/media.py。接口 `export_clips(source, clips, directory, transitions=None)`。

- [ ] 在 tests/test_batch.py 增加 test_export。混合竖屏静音和横屏有声，检查输出画布、声音与时长。
- [ ] 运行 `python -m pytest tests/test_batch.py -k test_export -q`，确认现有实现未满足断言。
- [ ] 来源映射按片段取值，统一画布、采样率、声道，复用转场和质检。
- [ ] 复跑上述命令，确认通过后检查 `git diff --check` 并提交该阶段文件。

### P6 回归

文件 tests/test_batch.py、README.md。接口 `POST /api/projects/{pid}/analyze`。

- [ ] 在 tests/test_batch.py 增加 test_analysis。无模型候选时断言 no_candidates，追加分析保留原片段。
- [ ] 运行 `python -m pytest tests/test_batch.py -k test_analysis -q`，确认现有实现未满足断言。
- [ ] 运行 python -m pytest -q、node --test tests/*.cjs，真实双源浏览器走查并检查 1440/650 布局。
- [ ] 复跑上述命令，确认通过后检查 `git diff --check` 并提交该阶段文件。
