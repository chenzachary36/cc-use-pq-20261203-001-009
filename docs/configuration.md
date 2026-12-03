# 配置文件

服务端配置的字段如下。示例中的证书指纹须替换为实际证书的 DER SHA-256，不带冒号，使用小写十六进制。

```json
{
  "listen": { "host": "127.0.0.1", "port": 8443 },
  "database": "private/relay.sqlite3",
  "tls": {
    "keyFile": "private/relay.key",
    "certFile": "private/relay-chain.pem",
    "clientCaFile": "private/client-trust.pem"
  },
  "auditKeyFile": "private/audit.key",
  "directory": {
    "projects": ["film"],
    "actors": [
      {
        "id": "office",
        "certificates": ["1111111111111111111111111111111111111111111111111111111111111111"],
        "memberships": [{ "project": "film", "role": "registrar" }]
      },
      {
        "id": "artist",
        "certificates": ["2222222222222222222222222222222222222222222222222222222222222222"],
        "memberships": [{ "project": "film", "role": "submitter" }]
      },
      {
        "id": "viewer",
        "certificates": ["3333333333333333333333333333333333333333333333333333333333333333"],
        "memberships": [{ "project": "film", "role": "reviewer" }]
      }
    ]
  },
  "limits": {
    "chunkBytes": 262144,
    "caseBytes": 67108864,
    "openDrafts": 8,
    "grantHours": 72
  }
}
```

数据库父目录由管理员创建，并限制访问。SQLite 使用 WAL，搬迁或备份由 SQLite 一致性备份工具完成。在仅保留数据库主文件的情况下，已接收且仍在 WAL 中的数据可能丢失。签名私钥与 TLS 私钥分别保管，审计公钥经受信任渠道交给核对人。更换签名密钥时，保留旧公钥及已经带走的核对点。

提交端、评阅端使用相同的配置格式，各自提供对应角色的客户端证书和私钥。

```json
{
  "url": "https://relay.example.edu:8443",
  "keyFile": "private/participant.key",
  "certFile": "private/participant-chain.pem",
  "serverCaFile": "server-trust.pem"
}
```

本地提交清单使用 `requestId`、`title` 和 `items`。每项包含 `id`、`kind`、`label`、`visibility`、`mediaType` 和 `path`。本地路径从清单所在目录解析。提交端计算大小与 SHA-256，并传入服务端声明。修订材料需使用新的请求编号。断线后用原清单和同一提交身份重新执行，可以从已登记位置继续。

评阅端在目标目录下用私有子目录保存部分数据和接收上下文，收到完整材料后原子落到最终路径。目标目录由评阅人控制。若进程被强制终止，切勿在原接收进程仍运行时清理锁。确认没有运行中的接收进程后，只清理对应私有子目录中的 `active` 锁文件，即可保留已接收字节重试。若评阅端换证书或换服务地址，重新建立本地接收上下文。服务端已办结的同一回执可在授权结束后重试确认。
