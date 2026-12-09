# OpenMontage 的适度借鉴

评估与实施日期：2026-12-09。分支：codex/export-quality。

## 采纳范围

保留盘见现有 FastAPI、原生前端、FFmpeg 和本机素材流程。本次研究上游文档，按项目需要独立实现技术检查；未安装 OpenMontage、未复制其源码或技能文件，未添加 Remotion/HyperFrames 或外部 API 依赖。

上游 video-editing 主要面向口播；sound-design 包含较多讲解混音规则，因此没有直接套用删停顿、压低配乐或固定响度等要求。当前运动集锦以真实动作与音乐为主，讲解继续后置。

## 作为后续开发原则采纳

- 先描述剪辑目标与动作范围，再安排切点和速度；卡点不能牺牲动作完整性。
- 可以组织开场、推进、高潮、收尾，但必须依据实际素材；不能自动把最长或运动量最大的片段当作最佳高潮。
- 运动高潮保留适当观看时间，不把所有片段压成相同节奏；没有动作识别证据时保留人工确认。
- 配乐、现场声和音效各有用途。保留欢呼、接盘和脚步等现场氛围；当前没有讲解，不套用人声优先的强制压低配乐规则。
- 每个导出保留可追溯的片段、速度、音乐和技术检查结果；不把技术通过当作审美、动作识别或版权通过。

## 本次已经落地

新增 app/quality.py，在每次导出完成混音后检查：

1. 视频尺寸和时长是否有效。
2. 实际时长与选段/速度计划的差值，容差按独立片段的帧与 AAC 包精度计算。
3. 需要配乐时是否确实存在音轨；原声模式允许无声素材。
4. 完整解码视频及音轨，发现损坏时不发布为成功任务。
5. 存在音轨时测量平均电平与采样峰值 dBFS；接近满幅或近静音给出提示。

每次保存 quality-report.json，任务提供 quality_status 和 quality_url；可通过 GET /api/jobs/{id}/quality 读取报告。
报告区分 passed、passed_with_warnings、incomplete、failed。超时仅标记检查未完成，允许下载但不宣称检查通过；损坏文件或缺失预期音轨使任务失败。
检查不会修改音量、裁切或素材。尚未实现自动 LUFS 归一化、真峰值测量、黑帧检测、逐切点音画同步检查或自动审美评分。

## 来源与许可

- https://github.com/OpenMontageInc/OpenMontage/blob/main/skills/creative/video-editing.md
- https://github.com/OpenMontageInc/OpenMontage/blob/main/skills/creative/sound-design.md
- https://github.com/OpenMontageInc/OpenMontage/blob/main/skills/meta/reviewer.md
- https://github.com/OpenMontageInc/OpenMontage/blob/main/LICENSE

上游为 AGPLv3；后续若需要直接引入代码或技能文件，应单独核对对应许可与依赖，保留来源。本次仅借鉴制作与质检思想，不将上游作为产品运行依赖。


## 验证结果

- `python -m pytest -q`：32 passed，2 条上游弃用提示；`node --test tests/test_mix_preview.cjs`：4 passed；`git diff --check` 通过。
- 新测试覆盖有效成片、静音提示、无声素材、缺失预期音轨、时长偏差、检查超时、坏文件、文件内容不改变，以及真实导出任务报告持久化/查询。
- 现有 62 秒真实配乐变速成片检查 passed：计划 62.0400 秒，探测 62.06 秒，平均电平 −12.2 dBFS、采样峰值 −1.3 dBFS；完整解码通过。
- 启动更新后的 8767 服务，从真实素材验证项目导出任务 893687b18c1e455eaea9ea2fd95e7a64，状态 completed，quality_status=passed；报告接口和磁盘报告均可读取。
- 本次未修改页面、CSS 或 app.js，现有界面与混剪交互保持原实现。质量报告当前通过 API/本机文件查看，页面展示后续按需求加入。
