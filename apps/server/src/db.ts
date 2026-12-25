import { DatabaseSync } from "node:sqlite";

export type Db = DatabaseSync;

/** Append-only. Each entry runs once, tracked by PRAGMA user_version. */
const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE channels (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    author_id TEXT NOT NULL REFERENCES users(id),
    body TEXT NOT NULL,
    parent_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
    client_id TEXT,
    created_at INTEGER NOT NULL,
    edited_at INTEGER,
    UNIQUE (author_id, client_id)
  );
  CREATE INDEX messages_channel_top ON messages(channel_id, id) WHERE parent_id IS NULL;
  CREATE INDEX messages_parent ON messages(parent_id, id) WHERE parent_id IS NOT NULL;
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    event TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
  `
  ALTER TABLE users ADD COLUMN email TEXT COLLATE NOCASE;
  CREATE UNIQUE INDEX users_email ON users(email) WHERE email IS NOT NULL;
  CREATE TABLE login_links (
    token_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL COLLATE NOCASE,
    created_at INTEGER NOT NULL
  );
  `,
  `
  -- Who may see an event: a JSON array of user ids, or NULL for everyone.
  ALTER TABLE events ADD COLUMN audience TEXT;

  ALTER TABLE channels ADD COLUMN kind TEXT NOT NULL DEFAULT 'channel'
    CHECK (kind IN ('channel', 'dm', 'issue'));
  -- JSON array of user ids for DMs, NULL when open to everyone. Never changes.
  ALTER TABLE channels ADD COLUMN members TEXT;
  -- JSON array of user ids notified about every message.
  ALTER TABLE channels ADD COLUMN watchers TEXT NOT NULL DEFAULT '[]';

  ALTER TABLE messages ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE messages ADD COLUMN mentions TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE messages ADD COLUMN deleted_at INTEGER;
  CREATE INDEX messages_channel ON messages(channel_id, id);

  CREATE TABLE reactions (
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    emoji TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (message_id, emoji, user_id)
  );
  CREATE TABLE files (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    size INTEGER NOT NULL,
    uploader_id TEXT NOT NULL REFERENCES users(id),
    message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX files_message ON files(message_id);
  CREATE TABLE channel_reads (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    last_read_id TEXT NOT NULL,
    PRIMARY KEY (user_id, channel_id)
  );

  CREATE VIRTUAL TABLE message_search USING fts5(id UNINDEXED, body, tokenize = 'porter unicode61');
  INSERT INTO message_search (id, body) SELECT id, body FROM messages;
  CREATE TRIGGER messages_search_insert AFTER INSERT ON messages BEGIN
    INSERT INTO message_search (id, body) VALUES (new.id, new.body);
  END;
  CREATE TRIGGER messages_search_update AFTER UPDATE OF body ON messages BEGIN
    UPDATE message_search SET body = new.body WHERE id = old.id;
  END;

  CREATE TABLE issues (
    id TEXT PRIMARY KEY,
    version INTEGER NOT NULL DEFAULT 1,
    number INTEGER NOT NULL UNIQUE,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    status TEXT NOT NULL,
    priority TEXT NOT NULL,
    assignee_id TEXT REFERENCES users(id),
    labels TEXT NOT NULL,
    creator_id TEXT NOT NULL REFERENCES users(id),
    channel_id TEXT NOT NULL UNIQUE REFERENCES channels(id),
    source TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    keys TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE inbox_items (
    id TEXT PRIMARY KEY,
    version INTEGER NOT NULL DEFAULT 1,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- What it's about; new activity on the same subject updates the same item.
    subject TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('unread', 'read', 'done')),
    at INTEGER NOT NULL,
    actor_id TEXT NOT NULL REFERENCES users(id),
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    thread_id TEXT,
    cause TEXT NOT NULL,
    UNIQUE (user_id, subject)
  );
  CREATE INDEX inbox_open ON inbox_items(user_id, at) WHERE state != 'done';
  `,
  `
  -- Email items have no actor or channel, so those move into one JSON column with the cause.
  CREATE TABLE inbox_items_2 (
    id TEXT PRIMARY KEY,
    version INTEGER NOT NULL DEFAULT 1,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('unread', 'read', 'done')),
    at INTEGER NOT NULL,
    about TEXT NOT NULL,
    UNIQUE (user_id, subject)
  );
  INSERT INTO inbox_items_2 SELECT id, version, user_id, subject, state, at,
    json_object('actorId', actor_id, 'channelId', channel_id, 'threadId', thread_id, 'cause', json(cause)) FROM inbox_items;
  DROP TABLE inbox_items;
  ALTER TABLE inbox_items_2 RENAME TO inbox_items;
  CREATE INDEX inbox_open ON inbox_items(user_id, at) WHERE state != 'done';

  -- How far each mailbox has been copied. IMAP uids only mean something within one uid_validity.
  CREATE TABLE mail_cursors (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    uid_validity TEXT NOT NULL,
    last_uid INTEGER NOT NULL
  );
  CREATE TABLE mail_messages (
    id INTEGER PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    uid INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    message_id TEXT,
    refs TEXT NOT NULL,
    from_name TEXT NOT NULL,
    from_address TEXT NOT NULL,
    people TEXT NOT NULL, -- JSON: to, cc, replyTo
    subject TEXT NOT NULL,
    text TEXT NOT NULL,
    html BLOB, -- gzipped
    attachments TEXT NOT NULL,
    at INTEGER NOT NULL,
    outgoing INTEGER NOT NULL,
    seen INTEGER NOT NULL,
    in_inbox INTEGER NOT NULL,
    UNIQUE (user_id, uid)
  );
  CREATE INDEX mail_thread ON mail_messages(user_id, thread_id, at);
  CREATE VIRTUAL TABLE mail_search USING fts5(subject, from_name, from_address, text,
    content = 'mail_messages', content_rowid = 'id', tokenize = 'porter unicode61');
  CREATE TRIGGER mail_search_insert AFTER INSERT ON mail_messages BEGIN
    INSERT INTO mail_search (rowid, subject, from_name, from_address, text)
    VALUES (new.id, new.subject, new.from_name, new.from_address, new.text);
  END;
  CREATE TRIGGER mail_search_delete AFTER DELETE ON mail_messages BEGIN
    INSERT INTO mail_search (mail_search, rowid, subject, from_name, from_address, text)
    VALUES ('delete', old.id, old.subject, old.from_name, old.from_address, old.text);
  END;
  -- So a retried send never goes out twice.
  CREATE TABLE mail_sends (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('sending', 'sent')),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, client_id)
  );
  `,
  `
  -- Changes made here that Gmail hasn't been told about yet.
  ALTER TABLE mail_messages ADD COLUMN unsaved_seen INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE mail_messages ADD COLUMN unsaved_inbox INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX mail_unsaved ON mail_messages(user_id) WHERE unsaved_seen OR unsaved_inbox;
  -- Until now, reading here was never passed on.
  UPDATE mail_messages SET unsaved_seen = 1 WHERE seen = 1 AND outgoing = 0;
  `,
  `
  CREATE TABLE companies (
    id TEXT PRIMARY KEY,
    version INTEGER NOT NULL DEFAULT 1,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE
  );
  -- People at customers. Kept apart from users, so nothing for the team ever applies to them.
  CREATE TABLE contacts (
    id TEXT PRIMARY KEY,
    version INTEGER NOT NULL DEFAULT 1,
    company_id TEXT NOT NULL REFERENCES companies(id),
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    can_sign_in INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE contact_links (
    token_hash TEXT PRIMARY KEY,
    contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE contact_sessions (
    token_hash TEXT PRIMARY KEY,
    contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE conversations (
    id TEXT PRIMARY KEY,
    version INTEGER NOT NULL DEFAULT 1,
    contact_id TEXT NOT NULL REFERENCES contacts(id),
    subject TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
    preview TEXT NOT NULL,
    at INTEGER NOT NULL,
    waiting INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX conversations_contact ON conversations(contact_id, at);
  CREATE TABLE support_messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('customer', 'reply', 'note')),
    -- A contact for 'customer', otherwise a user.
    author_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (author_id, client_id)
  );
  CREATE INDEX support_messages_conversation ON support_messages(conversation_id, id);
  `,
  `
  CREATE TABLE api_keys (
    id TEXT PRIMARY KEY,
    secret_hash TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  `,
  `
  -- Agents are teammates with their own name, so keys now belong to them instead of to people.
  DROP TABLE api_keys;
  ALTER TABLE users ADD COLUMN agent_of TEXT REFERENCES users(id);
  ALTER TABLE users ADD COLUMN removed_at INTEGER;
  CREATE TABLE agents (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    key_hash TEXT UNIQUE, -- NULL once it's removed
    support INTEGER NOT NULL,
    email INTEGER NOT NULL,
    last_used_at INTEGER
  );
  `,
  `
  -- agents.support now has levels: 0 none, 1 may draft replies, 2 may send them.
  ALTER TABLE conversations ADD COLUMN draft TEXT; -- JSON
  ALTER TABLE support_messages ADD COLUMN drafted_by TEXT;
  `,
  `
  CREATE TABLE code_changes (
    id TEXT PRIMARY KEY,
    version INTEGER NOT NULL,
    repo TEXT NOT NULL,
    branch TEXT NOT NULL,
    sha TEXT NOT NULL,
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    issues TEXT NOT NULL, -- JSON
    state TEXT NOT NULL,
    checks TEXT NOT NULL,
    pushed_by TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX code_changes_by_commit ON code_changes (repo, sha);
  `,
  `
  ALTER TABLE code_changes ADD COLUMN landing TEXT; -- JSON
  `,
  `
  CREATE TABLE code_repos (
    name TEXT PRIMARY KEY,
    version INTEGER NOT NULL,
    branch TEXT NOT NULL,
    sha TEXT NOT NULL,
    title TEXT NOT NULL,
    pushed_by TEXT NOT NULL,
    at INTEGER NOT NULL,
    checks TEXT NOT NULL
  );
  `,
  `
  ALTER TABLE code_changes ADD COLUMN since INTEGER NOT NULL DEFAULT 0;
  UPDATE code_changes SET since = at;
  `,
  `
  ALTER TABLE code_changes ADD COLUMN is_live INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE code_repos ADD COLUMN live_sha TEXT;
  ALTER TABLE code_repos ADD COLUMN live_at INTEGER;
  `,
  `
  ALTER TABLE files ADD COLUMN state TEXT NOT NULL DEFAULT 'ready';
  `,
  `
  ALTER TABLE files ADD COLUMN transcript TEXT;
  CREATE VIRTUAL TABLE transcript_search USING fts5(file_id UNINDEXED, transcript, tokenize = 'porter unicode61');
  CREATE TRIGGER transcript_search_update AFTER UPDATE OF transcript ON files WHEN new.transcript IS NOT NULL BEGIN
    INSERT INTO transcript_search (file_id, transcript) VALUES (new.id, new.transcript);
  END;
  CREATE TRIGGER transcript_search_delete AFTER DELETE ON files WHEN old.transcript IS NOT NULL BEGIN
    DELETE FROM transcript_search WHERE file_id = old.id;
  END;
  `,
  // Customers upload files too, and they aren't users. SQLite can't drop a reference, so the table is made again.
  `
  ALTER TABLE support_messages ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE new_files (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    size INTEGER NOT NULL,
    state TEXT NOT NULL,
    transcript TEXT,
    -- A user or a contact.
    uploader_id TEXT NOT NULL,
    -- Where it was sent, once it is.
    message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
    support_message_id TEXT REFERENCES support_messages(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    CHECK (message_id IS NULL OR support_message_id IS NULL)
  );
  INSERT INTO new_files (id, name, type, size, state, transcript, uploader_id, message_id, created_at)
    SELECT id, name, type, size, state, transcript, uploader_id, message_id, created_at FROM files;
  DROP TABLE files;
  ALTER TABLE new_files RENAME TO files;
  CREATE INDEX files_message ON files(message_id);
  CREATE INDEX files_support_message ON files(support_message_id);
  CREATE TRIGGER transcript_search_update AFTER UPDATE OF transcript ON files WHEN new.transcript IS NOT NULL BEGIN
    INSERT INTO transcript_search (file_id, transcript) VALUES (new.id, new.transcript);
  END;
  CREATE TRIGGER transcript_search_delete AFTER DELETE ON files WHEN old.transcript IS NOT NULL BEGIN
    DELETE FROM transcript_search WHERE file_id = old.id;
  END;
  `,
  `
  -- Channels whose messages ring someone's phone, and the message it last rang for.
  CREATE TABLE alerts (
    user_id TEXT NOT NULL REFERENCES users(id),
    channel_id TEXT NOT NULL REFERENCES channels(id),
    rung_id TEXT,
    rung_at INTEGER,
    PRIMARY KEY (user_id, channel_id)
  );
  `,
  `
  CREATE TABLE resources (
    id TEXT PRIMARY KEY,
    version INTEGER NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    -- The version that last changed the body, so a new title doesn't get in the way of whoever is writing.
    body_version INTEGER NOT NULL,
    creator_id TEXT NOT NULL REFERENCES users(id),
    editor_id TEXT NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  -- They're saved while being typed, so only the latest event of each is kept.
  CREATE INDEX events_resource ON events (json_extract(event, '$.resource.id')) WHERE json_extract(event, '$.type') = 'resource.saved';
  `,
  `
  -- Who was named in a resource, and by whom. They're told once whoever is writing stops for a while.
  CREATE TABLE resource_mentions (
    resource_id TEXT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id),
    by_id TEXT NOT NULL REFERENCES users(id),
    told INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (resource_id, user_id)
  );
  `,
  `
  CREATE TABLE calls (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL REFERENCES channels(id),
    -- Says that it started, and once it's over how long it was.
    message_id TEXT NOT NULL REFERENCES messages(id),
    started_by TEXT NOT NULL REFERENCES users(id),
    version INTEGER NOT NULL DEFAULT 1,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    -- User ids: who's in it now, and who has been.
    present TEXT NOT NULL DEFAULT '[]',
    joined TEXT NOT NULL DEFAULT '[]'
  );
  CREATE UNIQUE INDEX calls_open ON calls (channel_id) WHERE ended_at IS NULL;
  `,
];

export function openDb(path: string): Db {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  const { user_version: version } = db.prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  for (let i = version; i < MIGRATIONS.length; i++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[i]!);
      db.exec(`PRAGMA user_version = ${i + 1}`);
    });
  }
  return db;
}

export function transaction<T>(db: Db, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
