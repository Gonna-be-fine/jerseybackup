# AI 球衣概念设计流程（第一阶段）

第一阶段在现有 `POST /api/ai/design` 上增加可选的概念设计工作流，不改变旧请求的默认行为。

## 1. 生成三个概念

请求：

```json
{
  "workflow": "concept",
  "prompt": "为高一2班设计一套青春洋溢、战无不胜的篮球服",
  "productType": "basketball",
  "primaryText": "高一2班"
}
```

成功后读取 `result`：

- `status`: `concepts_ready`
- `conversationId`: 本次设计会话 ID
- `brief`: 结构化设计 Brief
- `concepts`: 三个概念方案，每个包含设计方向、配色、版片构思、视觉元素和效果图 URL

本次生成沿用现有设计费用（8 积分）。三个概念图片由当前 `IMAGE_GENERATION_PROVIDER` 决定使用 Gemini 或 ComfyUI。

## 2. 选择概念

请求：

```json
{
  "workflow": "concept",
  "conversationId": "上一步返回的 conversationId",
  "selectedConceptId": "上一步某个 concepts[].id",
  "prompt": "我选择这个方案"
}
```

返回：

- `result.status`: `concept_selected`
- `result.selectedConcept`: 被选中的概念
- `costPoints`: 0

选择操作不会重新生成图片，也不会再次扣除设计积分。相同 `conversationId` 的生成请求具有幂等保护。

## 3. 兼容性

不传 `workflow` 时，仍然走原来的单次设计流程和响应结构。前端需要显式传入 `workflow: "concept"` 才会使用新流程。

## 4. 图片存储

生成图片保存到：

`RESOURCE_BASE_DIR/ai-generated/concepts/`

通过现有静态资源路由 `/resources/` 对外提供。部署时确保：

- `RESOURCE_BASE_DIR` 指向后端静态资源根目录；
- 后端进程对该目录有写入权限；
- `RESOURCE_BASE_URL` 配置为浏览器可访问的资源域名（不包含末尾的 `/resources`）。

## 5. 数据库

开发环境当前 TypeORM 配置启用了 synchronize，会自动创建新增的 `ai_tasks.conversationId` 字段。

生产环境关闭了 synchronize，部署前需要执行：

```sql
ALTER TABLE ai_tasks
  ADD COLUMN conversationId VARCHAR(100) NULL;
```

对应 SQL 文件：`src/ai/migrations/20261130-add-ai-task-conversation-id.sql`。

## 6. 当前阶段边界

本阶段只完成 Brief、三个完整球衣概念效果图和概念选择的持久化。选择概念后返回 `concept_selected`，尚未执行真实 SVG 版片转换；下一阶段再实现 DesignState、版片设计引擎和增量修改。
