# HTTPS 接口

路径以 `/v1/projects/{project}` 开头。标识由小写 ASCII 字母、数字、下划线和短横线组成，以字母或数字开头，长度最多 48。请求体使用固定 `Content-Length`。普通操作使用 UTF-8 JSON，上传分片使用 `application/octet-stream`。材料响应禁用缓存。UTC 时间使用带毫秒的 ISO 8601 字符串。

## 提交和发布

| 方法与相对路径 | 使用角色和语义 |
| --- | --- |
| POST `/cases/{case}/revisions` | 提交人创建草稿。JSON 为 `requestId`、`title`、`items`。各材料字段为 `id`、`kind`、`label`、`visibility`、`mediaType`、`bytes`、`sha256` |
| GET `/cases/{case}/revisions` | 提交人查本人版本，保管员查档案全部版本。按版本号使用 `after`、`limit` |
| GET `/cases/{case}/revisions/{revision}` | 查询版本和各材料已接收的字节数 |
| PUT `/cases/{case}/revisions/{revision}/items/{item}/chunks/{offset}` | 上传从零开始的分片，`X-Chunk-SHA256` 为当前请求体摘要 |
| POST `/cases/{case}/revisions/{revision}/items/{item}/reset` | 提交人清空草稿中指定文件的已收内容 |
| POST `/cases/{case}/revisions/{revision}/seal` | 提交人完整性校验并封存 |
| POST `/cases/{case}/revisions/{revision}/abandon` | 提交人放弃草稿并释放其中的材料空间 |
| GET `/cases/{case}/release` | 保管员查询当前已发布版本和发布代 |
| POST `/cases/{case}/revisions/{revision}/publish` | 保管员提交 `generation`，表示开始操作时已知的发布代 |
| POST `/cases/{case}/revisions/{revision}/withdraw` | 保管员提交 `generation` 和 `reason`，撤回正在发布的版本 |
| GET `/cases/{case}/revisions/{revision}/verification` | 保管员核对本地分片、清单和版本审计关联 |

材料类别为 `work`、`report` 和 `contribution`，每类至少有一项材料可供评阅组读取。可见范围为 `panel` 或 `internal`。媒体类型为 `application/octet-stream`、`application/pdf`、`video/mp4`、`image/jpeg`、`image/png`、`text/plain` 之一。草稿创建后使用返回的 `chunkBytes` 作为分片对齐单位。按偏移量依次提交，同位置的相同分片可重试。末片验证完整文件摘要失败时，失败分片和进度不会登记，提交人可清空该材料后重新传输。首次发布的已知发布代为 0，发布和撤回各递增一代。档案只向更新的已封存版本推进。

## 授权、读取和回执

| 方法与相对路径 | 语义 |
| --- | --- |
| POST `/cases/{case}/grants` | 保管员提交 `grantId`、`reviewer`、`generation`、`revision`、`itemIds`、`expiresAt` |
| GET `/cases/{case}/grants` | 保管员按授权编号分页查询档案授权 |
| GET `/grants` | 评阅人按授权编号分页查询本人授权 |
| GET `/grants/{grant}` | 保管员查询授权及回执，评阅人取得本次授权的材料清单 |
| POST `/grants/{grant}/revoke` | 保管员以 `reason` 吊销授权 |
| HEAD、GET `/grants/{grant}/items/{item}` | 评阅人查询传输属性或读取材料 |
| POST `/grants/{grant}/items/{item}/receipt` | 评阅人提交清单内给出的 `receiptContext` 和已接收文件的 `sha256` |
| GET `/grants/{grant}/verification` | 保管员核对授权与版本、吊销记录、接收声明之间的关系 |

每次读取都检查证书、项目、持有人、授权范围、发布代和到期状态。小文件可完整读取，大文件需使用单一 HTTP 字节范围。可用 `X-Max-Range-Bytes` 协商单次读取大小，利用 `If-Match` 将读取绑定到材料 `ETag`。部分响应返回 206，`Content-Range` 的结束位置为包含端点。`Content-Digest` 校验此次响应字节，`Repr-Digest` 对应完整材料。错误范围返回 416，实体标记不匹配返回 412。授权结束后的新读取或首次声明返回 410，既有回执可用完全相同的请求重试。未获分配的身份查询返回 404。

## 审计

保管员可以用 GET `/audit?after=0&limit=50` 分页查看历史。POST `/audit/verify` 接收空对象或 `checkpoint`，后者包含 `seq`、`hash`。POST `/audit/export` 接收可选 `checkpoint` 和 `limit`，输出 Ed25519 签名的审计页和下一页核对点 `through`。保存已验证的 `through` 为独立 JSON，作为下一页离线验证的末尾参数。异地核对已带走的链尾能识别历史截短。审计页可能包含人员编号、版本和业务原因，应按校内材料保护。
