# Daylogue · 数据同步协议规范 (v1)

本文档定义了 Daylogue 客户端（macOS / iOS / Android / Desktop）与服务端（Cloudflare Workers + D1 + R2）之间进行增量数据同步的公共协议。

---

## 1. 核心设计原则

1. **本地优先 (Local-First)**：所有业务写操作先落本地 SQLite，随后后台异步推送，离线完全可用。
2. **单一记录信封 (Unified Record Envelope)**：所有业务数据类型（消息、日记、待办、账本、会话、标签、设置）包装在统一信封中传输。
3. **混合逻辑时钟与 LWW (HLC & Last-Write-Wins)**：
   - 记录粒度解决冲突。
   - `incoming.hlc > existing.hlc` 时胜出，更新并赋予新的 `seq`。
   - 格式：`<毫秒时间戳13位>-<计数4位>-<设备ID>`（例：`1763184000123-0001-dev_macos_01`），支持直接字典序比较。
4. **软删除墓碑 (Tombstone)**：删除操作上传 `deleted: true`，服务端永久保留墓碑记录，防止离线设备重新写入已删除数据。
5. **增量拉取游标 (Cursor Pull)**：服务端为每次生效的变更分配单调递增的整数 `seq`，客户端保存上一次同步成功的最大 `seq` 作为游标。
6. **媒体解耦 (Content-Addressable Blobs)**：图片与语音等大文件通过 SHA-256 去重并独立流式上传/下载到 R2，记录只引用 `media.hash`。
7. **危险区确认**：删除所有远端数据必须由调用方传递精确的确认短语 `我知道要删除远端数据`。

---

## 2. 记录信封格式 (Record Envelope)

```typescript
interface SyncEnvelope<T = Record<string, unknown>> {
  /** 记录类型：session | message | diary | todo | bill | tag | setting | (未知扩展) */
  type: string;
  /** 记录主键：uuid / dateString / name / settingKey */
  id: string;
  /** Schema 版本号，默认 1 */
  v: number;
  /** 所属用户 ID (UID)，如 usr_01jk... */
  uid: string;
  /** 混合逻辑时钟：<timestamp_ms>-<counter_4digits>-<deviceId> */
  hlc: string;
  /** 业务时间戳（毫秒），用于后台过滤与时间线排序 */
  ts: number;
  /** 是否已删除 */
  deleted: boolean;
  /** 业务数据负载（deleted 为 true 时为 null） */
  data: T | null;
}
```

### 各类型 ID 与 data 字段定义

| type | id 规则 | data 字段 (camelCase) | ts 取值 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `session` | `dateString` (例: `2026-11-15`) | `dateString`, `diaryMarkdown`, `moodScore`, `keywords`, `lastSummarizedAt`, `lastUpdatedAt`, `lastMessagePreview` | `lastUpdatedAt` | 每日会话元信息 |
| `message` | `uuid` | `sessionKey`, `timestamp`, `role` (0=用户, 1=AI), `type` (0=文字, 1=语音, 2=图片, 3=日记, 4=重置), `status`, `content`, `media`, `mediaMetadata`, `quoteMessageUuid`, `generatedEntities`, `intent`, `isInspire`, `isSystem`, `diaryRecordId`, `errorCode`, `errorMessage` | `timestamp` | 对话记录。含 `media: {hash, mime, size, kind}` |
| `diary` | `uuid` | `sessionKey`, `content`, `moodScore`, `moodLabel`, `keywords`, `createdAt`, `updatedAt`, `isEnabled` | `createdAt` | 结构化日记 |
| `todo` | `uuid` | `content`, `isCompleted`, `isGoal`, `dueDate`, `reminderTimeText`, `reminderTime`, `tags`, `sourceMessageUuid`, `createdAt` | `createdAt` | 待办项 |
| `bill` | `uuid` | `amount`, `category`, `description`, `occurredAt`, `sourceMessageUuid`, `isIncome` | `occurredAt` | 记账记录 |
| `tag` | `name` | `name`, `createdAt` | `createdAt` | 标签 |
| `setting` | `key` (`language` \| `models` \| `ai`) | 根据 key 不同：<br>- `language`: `{language: string}`<br>- `models`: `{providers: object, assignments: object}`<br>- `ai`: `{thinkingEffort: string, timeoutSecs: number}` | 客户端修改时间 | 模型配置含 API Key |

---

## 3. API 接口定义

所有接口均基于 HTTP/HTTPS，Base Path 为 `/api/v1`。
同步接口均需要通过 Header 传递身份凭证与设备信息：
- `Authorization: Bearer <SyncToken>`
- `X-Device-Id: <deviceId>`

### 3.1 连通性测试：`GET /api/v1/ping`
验证 Token 是否有效及获取服务端状态。

- **Response 200**:
```json
{
  "ok": true,
  "protocol": 1,
  "server": "0.1.0",
  "time": 1763184000000,
  "user": {
    "id": "usr_01jk98az",
    "name": "爸爸"
  },
  "members": [
    {
      "id": "usr_01jk98az",
      "name": "爸爸",
      "color": "blue",
      "updatedAt": 1763184000000
    }
  ]
}
```
- **Response 401**: Token 无效或已吊销。

---

### 3.2 推送变更：`POST /api/v1/push`
客户端将本地待上传的变更打包推送到服务端（单次最多 200 条）。

- **Request Body**:
```json
{
  "deviceId": "dev_macos_01",
  "deviceName": "MacBook Pro",
  "platform": "macos",
  "records": [
    /* SyncEnvelope 数组 */
  ]
}
```

- **服务端处理逻辑**：
  1. 在同一个 D1 `batch()` 事务内完成版本判断、序号分配、记录写入和冲突读取。
  2. 只有 `incoming.hlc > existing.hlc` 或记录不存在时才递增全局 `meta.seq` 并写入；同版本重传不分配新序号。
  3. HLC 比较使用事务执行时的当前记录，不能先在 JavaScript 中读取并判断，再无条件覆盖。
  4. 冲突返回事务内读取到的服务端版本。客户端按 HLC 合并；不能覆盖上传期间又产生的较新本地编辑。
  5. `accepted` 只确认本次请求的记录版本。客户端按 type/id/HLC 清除对应快照，不按 id 清空后来新增的待发修改。
  6. 后台删除单条记录和清空空间也必须在同一事务内分配序号并写入墓碑；事务失败时计数器与记录一起回滚。
  7. 家庭组协作与权限保护：
     - 所有 `setting` / `user_setting` 记录不参与自动 `push` / `pull`（旧客户端推来的 `setting` 直接归入 `accepted` 返回，不落库也不下发），避免不同设备或家庭成员之间互相覆盖配置。
     - 更新已有记录时保留原作者 `uid`（不覆盖为后来编辑者的 `uid`）；仅对空/默认占位 `usr_default` 进行认领补全。
     - `todo` 允许家庭成员协作更新（如共同勾选完成状态），但禁止非作者删除；`message` 与 `bill` 仅允许作者修改或删除；`session`、`tag`、`diary` 允许协作更新。越权请求被拒并记入 `rejected`，同时通过 `conflicts` 下发服务端权威版本供客户端回滚。
  8. 成功提交后再更新设备活跃信息和统计日志。日志不参与业务提交结果。

- **Response 200**:
```json
{
  "ok": true,
  "accepted": ["msg_uuid_1", "todo_uuid_2"],
  "rejected": [],
  "conflicts": [
    /* 发生冲突或越权被拒时服务端保留的 SyncEnvelope */
  ],
  "cursor": 128
}
```

---

### 3.3 拉取变更：`GET /api/v1/pull`
客户端拉取自上次游标以来的所有增量变更。

- **Query Parameters**:
  - `since`: 整数，起始游标 `seq`（不含），首次同步传 `0`。
  - `limit`: 返回数量限制，默认 500，最大 1000。

- **Response 200**:
```json
{
  "ok": true,
  "records": [
    /* SyncEnvelope 附带 seq 字段 */
  ],
  "next": 150,
  "hasMore": false,
  "members": [
    /* 当前空间（家庭组）的成员目录 */
  ]
}
```
- **隔离规则**：`pull` 自动过滤所有 `setting` / `user_setting`，并且对 `isInspire === true` 或 `sessionKey === 'inspire_session'` 的非删除灵感消息按当前 Token 对应的 `uid` 严格隔离，仅对作者本人返回。

#### 游标的含义与推进规则

- 服务端 `seq` 是已提交变更的全局序号；禁止先通过独立请求预留序号，再延迟提交记录。序号不重置，已有数据及协议字段不变。
- 客户端的本地游标表示已处理并落库的远端进度。没有游标时使用 `0`，不能使用远端当前最大值初始化。
- `/push` 的 `cursor` 是上传事务提交时的远端位置，**不是**这台设备的拉取进度。客户端仍从原来的本地游标调用 `/pull`。
- 只有整页记录完成解析并成功合并到本地后，才能将本地游标更新为该页的 `next`；任一记录失败都不推进。媒体引用/下载任务必须持久化，媒体失败后可以独立重试。
- 本地待发队列独立于拉取游标。游标追平也不代表本地修改和媒体已全部上传。
- `devices.last_pull_seq` 仅记录设备请求中声明的 `since`，作为已经处理进度的确认；返回页面的 `next` 尚未经设备确认，不能提前记为已保存。该字段用于观测，不能代替设备自己的持久化游标。
- 全局序号可能包含其他空间的变更；某一空间的本地游标无需等于全局最大值。拉取按 `space_id` 与 `seq > since` 筛选。

D1 的原子回滚保证参见 [官方 batch 文档](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)。

本次代码修改无需新增数据库迁移或重置 `meta.seq`。若旧版本曾漏拉记录，应在修复部署后执行客户端已有的全量合并（从 `0` 拉取）补齐；不能以远端最大序号跳过历史。

---

### 3.4 媒体文件：`HEAD / PUT / GET /api/v1/blobs/:sha256`
- **HEAD `/api/v1/blobs/:sha256`**：
  - 检查文件是否存在。200 表示已存在，404 表示需上传。
- **PUT `/api/v1/blobs/:sha256`**：
  - 上传媒体原始流，带 Header `Content-Type`。
  - 服务端计算哈希校验，匹配则存入 R2 及 `blobs` 表，不匹配返回 400。
- **GET `/api/v1/blobs/:sha256`**：
  - 下载媒体文件流。

---

### 3.5 手动 AI 配置同步：`GET / PUT /api/v1/settings`
按当前 Token 绑定的家庭成员 `uid` 独立存储与同步个人 AI 配置（模型供应商、模型分配、AI 偏好等），不参与自动同步；语言、主题等设备偏好始终纯本地保存。

- **GET `/api/v1/settings`**：拉取当前 `uid` 的云端 AI 配置快照。
  - **Response 200**: `{ "ok": true, "userId": "usr_...", "exists": true, "updatedAt": 1763184000000, "settings": { "models": { "providers": {}, "assignments": {} }, "ai": {} } }`
- **PUT `/api/v1/settings`**：上传当前 `uid` 的 AI 配置快照。若 `models.providers` 为空或不包含任何可用供应商配置，服务端返回 `400 { "ok": false, "code": "empty_ai_config" }`，拒绝覆盖。

---

### 3.6 危险区清空远端：`POST /api/v1/wipe`
**安全限制（家庭组模式）**：客户端设备禁止直接清空全空间远端数据，调用 `/api/v1/wipe` 将直接返回 `403 Forbidden`。清空全量远端数据必须由管理员在同步服务管理后台（`/settings`）输入确认短语 `我知道要删除远端数据` 后执行。

---

## 4. 确认短语常量 (Wipe Phrase)

全系统严格统一使用以下短语：
```typescript
export const WIPE_PHRASE = "我知道要删除远端数据";
```
