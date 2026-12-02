Z.ai / 智谱 Coding CN 模型目录修复（2026-11-30）
范围：本机 LearnHarness 中文版 zh-0.7.0-r4，provider=zai-coding-cn。
来源：官方 Coding Plan 文档 + 用户已配置接口的只读 GET /models + Pi 远端元数据。
官方套餐支持：glm-5.4、glm-5.3、glm-5.3-flash。国际 Z.ai 官方套餐文档也列出相同三个名称；未使用国内密钥访问国际接口。
/models 返回更多旧版和标准 API 模型，并不证明套餐额度或账号可调用权限。

实现：
1. 用三个已交叉核对模型替换本地 SDK 的 Coding CN catalog。
2. 在 SDK ModelsImpl.setProvider 包装该 provider 的 getModels/getAllModels；包含宿主 overlay，防止不准确的 Pi 刷新再次引入 Highspeed 或其他未经本次核对的条目。其他 provider 不受影响。
3. 5.4 的客户端预算设为官方建议的 512000；模型真实窗口为 1M，图片输入、最大输出和协议元数据采用 Pi 当前条目并对照官方文档。
4. 只把用户 cheap 槽位从 glm-5.3-highspeed 改为 glm-5.3-flash，保留 low。strong=glm-5.3/high、vision=glm-5.3-flash/low；既有会话继续原模型。
5. 自动更新仍关闭，中文包与数据保留。

验证：
- 本机 GET 官方模型列表成功；无生成调用。
- SDK 测试：正确目录、Highspeed 查询拒绝、恶意/过期 overlay 不重新引入、5.4 图片与上下文元数据、其他 provider 不受影响。
- 隔离 profile 的实际 Next API：GET /api/models 返回三个模型；PUT 选择 Highspeed 返回400；有效 Flash 配置返回200。
- 应用已重启。未做真实模型对话、视觉或工具调用验证。

使用建议：
当前稳妥配置：强力 GLM-5.3/high，轻量 GLM-5.3-Flash/low，视觉 GLM-5.3-Flash/low（复杂图片改high）。
尝试新旗舰：新会话选 GLM-5.4/high；难题临时max。不要把所有后台任务都设max。
压缩阈值先保留150000；模型窗口与压缩阈值不是同一项。并发建议先2，有限流再降1。后二项未自动修改。
模型计费以官方额度记录为准，Pi 的美元估算（尤其5.4记录中的0）不代表免费。
官方指定工具清单未列出 LearnHarness，不能因它使用 Pi 库就视为 Pi Coding Agent。不能保证 LearnHarness 调用享受套餐权益。未自动切到标准计费接口。

这是2026-11-30核对后的本地快照，不是持续实时同步器。以后新模型需重新核实并更新 allowedModels。上游/依赖升级可能覆盖本地补丁。
备份：settings.before-highspeed-fix.json；SDK models.js.before-zai-fix、zai-coding-cn.json.before-zai-fix。
apply.py 可以对尚未打补丁的新运行目录重现修复；用户设置变更单独处理，不包含密钥。

来源：
https://docs.bigmodel.cn/cn/coding-plan/overview
https://docs.bigmodel.cn/cn/coding-plan/latest-model
https://docs.bigmodel.cn/cn/coding-plan/learning-resources/flash-and-glm-5-4
https://docs.bigmodel.cn/cn/guide/models/vlm/glm-5.3-flash
https://docs.bigmodel.cn/cn/coding-plan/tool/others
https://docs.z.ai/devpack/overview
https://docs.z.ai/guides/llm/glm-5.4
https://pi.dev/api/models/providers/zai-coding-cn?types=chat
