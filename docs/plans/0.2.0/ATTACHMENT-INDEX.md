# 0.2.0 独立附件索引

> 状态：设计稿，2026-12-19。尚未实现；本文件是 0.2.0 的独立索引切换。0.1.x 继续使用挂在批次上的附件索引字段。
>
> 关联：[0.1.x 计划](../0.1.x/README.md)、[BOX-INDEX](BOX-INDEX.md)、[REQUEST-BUDGET](REQUEST-BUDGET.md)、
> [KEYBOX-MIGRATION](KEYBOX-MIGRATION.md)。

## 1. 目标与边界

- 附件索引从“挂在事件批次上的字段”改为会话作用域的独立索引记录；
- 索引可以在没有新事件批次时追加（静态会话补传），不再伪造空批次；
- 索引内容仍是加密文件，服务器只保存不透明引用和必要运维字段，永远不解析 `attachmentId`、文件名或附件到密文的映射；
- 索引属于会话作用域，**不进入账号盒子**，也不改变 Vault；
- 旧帧绑定索引由迁移脚本统一转换为新独立索引格式；新客户端不保留旧格式读取路径。

## 2. 表结构

```sql
CREATE TABLE IF NOT EXISTS session_attachment_indexes (
  dataset           TEXT NOT NULL,
  session_id        TEXT NOT NULL,   -- 服务端不透明会话 ID
  index_seq         INTEGER NOT NULL, -- 服务端分配的会话内顺序
  index_id          TEXT NOT NULL,    -- 客户端生成的随机 ID，进入索引 AAD
  index_blob_sha256 TEXT NOT NULL,    -- 加密索引 blob，kind='attachment-index'
  bytes             INTEGER NOT NULL,
  created_at        INTEGER NOT NULL,
  PRIMARY KEY (dataset, session_id, index_seq),
  UNIQUE (dataset, session_id, index_id)
);

CREATE TABLE IF NOT EXISTS session_attachment_blobs (
  dataset                TEXT NOT NULL,
  session_id             TEXT NOT NULL,
  index_seq              INTEGER NOT NULL,
  attachment_blob_sha256 TEXT NOT NULL, -- 附件密文 blob，kind='attachment'
  PRIMARY KEY (dataset, session_id, index_seq, attachment_blob_sha256)
);
```

- 索引文件本身存于现有 `blobs`/blob 目录，`session_attachment_indexes` 只存引用；
- `session_attachment_blobs` 保存服务端校验和清理所需的附件密文引用；它不含 `attachmentId` 或文件名；
- 服务器验证 index blob 和附件 blob 的存在、kind、大小和数量上限；不解析索引内容；
- `index_seq` 由服务端分配，`index_id` 由客户端在加密前生成并进入 AAD；精确的 AAD/格式版本在实现时冻结。

## 3. 写入与同步语义

- 索引写入受全局写租约约束；
- 正常追加事件时，可在同一个 append 事务中登记本次新增的索引记录；静态会话补传走独立的索引登记入口；
- 服务端用 `index_id`/请求幂等键防止重试生成重复记录；同一索引内容重试不得产生新行；
- 单个索引的附件数量沿用现有上限（256）；索引 blob 大小受现有 blob 限制；
- 索引属于会话，不绑定 frame 序号；一个索引可覆盖历史附件引用；
- 登记新索引会增加会话的 `attachmentIndexRevision`（具体字段/别名待定）并推进会话 revision/变更发现，即使事件头没有变化。

## 4. 读取与完整性

- 拉取会话时先取得该会话的索引列表/新增索引，再在 apply 事件前下载所需附件；缺少索引或附件时阻塞该会话，不写出半成品；
- 索引列表只返回引用，索引内容和附件内容通过 blob 批量接口下载；
- 客户端解密索引、校验 AAD，再把附件密文映射到 `attachmentId`；服务端不参与语义映射；
- 旧会话缺失索引时，迁移脚本可以扫描解密后的事件引用生成新的加密索引（或缺失状态）；无索引/`tooLarge` 的状态保留，由附件清单/修复流程展示；
- 不把 `attachmentId`、文件名或缺失清单明文写入数据库表。

## 5. 生命周期与清理

- 会话存档/恢复保留索引；
- 会话移除、重置、彻底清理时清理对应的索引行、附件引用行和相应 blob（遵守既有引用检查和 GC 流程）；
- 迁移旧数据后，旧 manifest/frame 上的 `attachmentIndexSha256`/`attachmentBlobs` 字段、旧索引 blob 在验证通过后清理；
- 服务端管理/清理代码要从索引表和附件引用表收集 blob，不能只扫描 manifest 帧。

## 6. 迁移与缺失附件

- 迁移脚本解密旧帧绑定索引，解析旧映射，按新格式重新加密并写入两张表；
- 如果附件密文也在主密钥迁移中重加密，索引里的附件密文哈希同步更新；
- 脚本扫描解密后的事件附件引用（沿用 DSH 事件载体规则和当前附件收集口径），对比旧索引与 blob：
  - 能找到原件的附件进入新索引；
  - 找不到的引用、旧的 `tooLarge` 项记录为加密的缺失状态/数量，附件清单解密后显示缺少数量；
  - 缺失附件由之后持有原件的设备走修复流程补传，服务端不伪造映射。
- 旧索引转换在迁移脚本中统一完成，不保留旧格式运行期兼容分支。

## 7. 与其他部分的关系

- 账号盒子只保存会话节点、工作区归属、标题和本机会话映射；不包含附件索引；
- Vault 不参与附件索引；Vault 记录和历史保持不变；
- 发现流只报告会话/索引修订；索引列表与索引内容由专门/批量接口按需读取；
- 0.1.x 继续使用帧绑定索引和批次字段；0.2.0 才切换独立索引并移除旧格式运行期读取分支；
- 请求预算与批量附件索引引用接口见 [REQUEST-BUDGET](REQUEST-BUDGET.md)。

## 8. 待细化

- 索引内容载荷的最终字段、缺失标记/数量的编码、AAD 和索引格式版本；
- 索引登记入口的最终路径、幂等字段和上限；
- 会话摘要/变更响应中的索引修订字段；
- 迁移脚本旧索引转换的实现细节。
