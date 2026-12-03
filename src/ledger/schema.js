export const schema = `
  CREATE TABLE cases (
    project TEXT NOT NULL,
    case_id TEXT NOT NULL,
    next_revision INTEGER NOT NULL DEFAULT 1 CHECK(next_revision >= 1),
    current_revision INTEGER,
    highest_published INTEGER NOT NULL DEFAULT 0 CHECK(highest_published >= 0),
    generation INTEGER NOT NULL DEFAULT 0 CHECK(generation >= 0),
    PRIMARY KEY(project, case_id),
    FOREIGN KEY(project, case_id, current_revision) REFERENCES revisions(project, case_id, revision)
  ) STRICT;

  CREATE TABLE revisions (
    project TEXT NOT NULL,
    case_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision >= 1),
    request_id TEXT NOT NULL,
    author TEXT NOT NULL,
    title TEXT NOT NULL,
    manifest_digest TEXT NOT NULL CHECK(length(manifest_digest) = 64),
    state TEXT NOT NULL CHECK(state IN ('draft', 'sealed', 'withdrawn', 'abandoned')),
    created_at INTEGER NOT NULL,
    sealed_at INTEGER,
    chunk_bytes INTEGER NOT NULL CHECK(chunk_bytes BETWEEN 1024 AND 1048576),
    withdrawn_at INTEGER,
    PRIMARY KEY(project, case_id, revision),
    UNIQUE(project, case_id, author, request_id),
    FOREIGN KEY(project, case_id) REFERENCES cases(project, case_id)
  ) STRICT;
  CREATE INDEX revision_by_draft ON revisions(project, state) WHERE state = 'draft';

  CREATE TABLE items (
    project TEXT NOT NULL,
    case_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    item_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('work', 'report', 'contribution')),
    label TEXT NOT NULL,
    visibility TEXT NOT NULL CHECK(visibility IN ('panel', 'internal')),
    media_type TEXT NOT NULL,
    total_bytes INTEGER NOT NULL CHECK(total_bytes > 0),
    content_digest TEXT NOT NULL CHECK(length(content_digest) = 64),
    received_bytes INTEGER NOT NULL DEFAULT 0 CHECK(received_bytes >= 0 AND received_bytes <= total_bytes),
    PRIMARY KEY(project, case_id, revision, item_id),
    FOREIGN KEY(project, case_id, revision) REFERENCES revisions(project, case_id, revision)
  ) STRICT;

  CREATE TABLE chunks (
    project TEXT NOT NULL,
    case_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    item_id TEXT NOT NULL,
    byte_offset INTEGER NOT NULL CHECK(byte_offset >= 0),
    end_offset INTEGER NOT NULL CHECK(end_offset > byte_offset),
    payload BLOB NOT NULL CHECK(length(payload) = end_offset - byte_offset),
    content_digest TEXT NOT NULL CHECK(length(content_digest) = 64),
    PRIMARY KEY(project, case_id, revision, item_id, byte_offset),
    FOREIGN KEY(project, case_id, revision, item_id) REFERENCES items(project, case_id, revision, item_id)
  ) STRICT;

  CREATE TABLE grants (
    project TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    case_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    generation INTEGER NOT NULL CHECK(generation > 0),
    reviewer TEXT NOT NULL,
    issuer TEXT NOT NULL,
    start_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK(expires_at > start_at),
    revoked_at INTEGER,
    PRIMARY KEY(project, grant_id),
    FOREIGN KEY(project, case_id, revision) REFERENCES revisions(project, case_id, revision)
  ) STRICT;
  CREATE INDEX grant_by_case ON grants(project, case_id, grant_id);
  CREATE INDEX grant_by_reviewer ON grants(project, reviewer, grant_id);

  CREATE TABLE grant_items (
    project TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    PRIMARY KEY(project, grant_id, item_id),
    FOREIGN KEY(project, grant_id) REFERENCES grants(project, grant_id)
  ) STRICT;

  CREATE TABLE receipts (
    project TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    content_digest TEXT NOT NULL CHECK(length(content_digest) = 64),
    received_at INTEGER NOT NULL,
    PRIMARY KEY(project, grant_id, item_id),
    FOREIGN KEY(project, grant_id, item_id) REFERENCES grant_items(project, grant_id, item_id)
  ) STRICT;

  CREATE TABLE audit (
    project TEXT NOT NULL,
    seq INTEGER NOT NULL CHECK(seq > 0),
    at INTEGER NOT NULL,
    actor TEXT NOT NULL,
    event TEXT NOT NULL,
    subject TEXT NOT NULL,
    details TEXT NOT NULL,
    previous TEXT NOT NULL CHECK(length(previous) = 64),
    hash TEXT NOT NULL CHECK(length(hash) = 64),
    PRIMARY KEY(project, seq)
  ) STRICT;
  CREATE INDEX audit_by_subject ON audit(project, subject, event, seq);
  PRAGMA application_id = 1196574035;
  PRAGMA user_version = 1;
`
