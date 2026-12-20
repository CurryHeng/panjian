# 剪辑导轨实施计划

目标是让飞盘集锦的原片标记、自动初剪和人工调整在同一工作台完成。按已审核的导轨清单实施，沿用原生 JS、CSS 变量、元素 ID 和现有保存、导出接口。

- [x] 在 tests/test_editor.cjs 先验证交叠不重复计时、倍速裁边、调序和推断来源。运行 node --test tests/test_editor.cjs 确认旧版缺少这些接口。
- [x] 在 app/static/editor-model.js 实现可测试的映射，mix-preview.js 开放既有 planClips、seek 和进度事件，复跑 Node 测试。
- [x] 重排 app/static/index.html，在 css/editor.css 和 editor.js 连接素材、属性和主轨，复用原有编辑事件。用独立 ZHUYING_DATA 在 /workspace 检查真实单视频和多视频。
- [x] 运行 python -m pytest -q 和 node --test tests/*.cjs，检查 1440、650、390 像素布局、保存恢复、配乐及导出。记录测试局限，真实队员访谈独立进行。
