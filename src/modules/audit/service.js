/** Append-only audit log writer. Never pass passwords, hashes, tokens or Aadhaar here. */
export function writeAudit(db, { actor = null, username = null, action, entity = null, entityId = null, detail = null, ip = null }) {
  if (!action) throw new Error('audit action is required');

  db.prepare(
    `INSERT INTO audit_log (user_id, username, action, entity, entity_id, detail, ip)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    actor?.id ?? null,
    username ?? actor?.username ?? null,
    action,
    entity,
    entityId === null || entityId === undefined ? null : String(entityId),
    detail === null || detail === undefined ? null : String(detail).slice(0, 500),
    ip,
  );
}

export function listAudit(db, limit = 200) {
  return db
    .prepare(
      `SELECT id, at, username, action, entity, entity_id, detail, ip
       FROM audit_log ORDER BY id DESC LIMIT ?`,
    )
    .all(limit);
}
