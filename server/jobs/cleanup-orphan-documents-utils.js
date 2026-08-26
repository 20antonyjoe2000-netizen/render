const fs = require("fs");

const DEFAULT_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Load all database references needed by cleanup as one fail-closed operation.
 * A rejected query must reach the caller so no files are mistaken for orphans.
 */
async function loadCleanupReferences(prisma) {
  const [parsedFiles, documents] = await Promise.all([
    prisma.workspace_parsed_files.findMany({
      select: { filename: true },
    }),
    prisma.workspace_documents.findMany({
      select: { docpath: true, metadata: true },
    }),
  ]);

  return { parsedFiles, documents };
}

/**
 * Only return orphan candidates old enough that an in-flight upload cannot be
 * mistaken for a stale file. Missing or unreadable files are ignored.
 */
function findMatureOrphans(
  filePaths,
  { isReferenced = () => false, now = Date.now(), graceMs } = {}
) {
  const ageLimit =
    Number.isFinite(graceMs) && graceMs >= 0
      ? graceMs
      : DEFAULT_ORPHAN_GRACE_MS;

  return filePaths.filter((filePath) => {
    if (isReferenced(filePath)) return false;

    try {
      const stats = fs.statSync(filePath);
      return now - stats.mtimeMs >= ageLimit;
    } catch {
      return false;
    }
  });
}

function findOrphanVectorRows(
  rows,
  liveDocIds,
  { now = Date.now(), graceMs } = {}
) {
  const ageLimit =
    Number.isFinite(graceMs) && graceMs >= 0
      ? graceMs
      : DEFAULT_ORPHAN_GRACE_MS;

  return rows
    .filter((row) => {
      if (!row.workspaceDocId || liveDocIds.has(row.workspaceDocId))
        return false;
      const createdAt = Date.parse(row.vectorCreatedAt || "");
      return Number.isFinite(createdAt) && now - createdAt >= ageLimit;
    })
    .map((row) => row.id);
}

module.exports = {
  DEFAULT_ORPHAN_GRACE_MS,
  findMatureOrphans,
  findOrphanVectorRows,
  loadCleanupReferences,
};
