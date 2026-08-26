const fs = require("fs");
const path = require("path");
const { default: slugify } = require("slugify");
const { log, conclude } = require("./helpers/index.js");
const { directUploadsPath } = require("../utils/files");
const { safeJsonParse } = require("../utils/http");
const { getVectorDbClass } = require("../utils/helpers");
const {
  DEFAULT_ORPHAN_GRACE_MS,
  findMatureOrphans,
  findOrphanVectorRows,
  loadCleanupReferences,
} = require("./cleanup-orphan-documents-utils");

const storageRoot =
  process.env.NODE_ENV === "development"
    ? path.resolve(__dirname, "../storage")
    : path.resolve(process.env.STORAGE_DIR);

/**
 * Sweep orphaned vector rows out of the LanceDB namespace for every workspace.
 *
 * Deleted documents (e.g. removeDocuments / Document.delete) remove the
 * workspace_documents row and the document_vectors rows, but the actual vectors
 * can be left behind in LanceDB when the vectorId lookup comes back empty or a
 * previous deletion path didn't reach `deleteDocumentFromNamespace`. Those stale
 * chunks then compete in similarity search and can crowd out the correct
 * document (a deleted mega-document polluted every DEVA query in this repo).
 *
 * This compares every LanceDB row's workspaceDocId against the live
 * workspace_documents table and deletes rows for docIds with no DB record.
 * Deletes are batched by row `id` (the same column `deleteDocumentFromNamespace`
 * filters on). Any database or vector scan error aborts the whole cleanup so
 * a partial snapshot can never be treated as authoritative.
 */
async function sweepOrphanVectors(prisma, graceMs) {
  const workspaces = await prisma.workspaces.findMany({
    select: { slug: true },
  });
  const liveDocIds = new Set(
    (
      await prisma.workspace_documents.findMany({ select: { docId: true } })
    ).map((d) => d.docId)
  );

  const VectorDb = getVectorDbClass();
  const { client } = await VectorDb.connect();

  for (const { slug } of workspaces) {
    if (!(await VectorDb.namespaceExists(client, slug))) continue;
    const table = await client.openTable(slug);

    const rows = await table.query().limit(1_000_000).toArray();
    // Legacy rows without a stable document identity are preserved. Deleting
    // them based on their vector row ID can erase valid document embeddings.
    const orphanRowIds = findOrphanVectorRows(rows, liveDocIds, { graceMs });

    if (orphanRowIds.length === 0) {
      log(`  ${slug}: no orphan vectors`);
      continue;
    }

    log(`  ${slug}: ${orphanRowIds.length} orphan vector(s) found`);
    const BATCH = 500;
    for (let i = 0; i < orphanRowIds.length; i += BATCH) {
      const batch = orphanRowIds.slice(i, i + BATCH);
      const idList = batch.map((id) => `'${id}'`).join(",");
      await table.delete(`id IN (${idList})`);
    }
    log(`  ${slug}: purged orphan vectors`);
  }
}

async function batchDeleteFiles(filesToDelete, batchSize = 500) {
  let deletedCount = 0;
  let failedCount = 0;

  for (let i = 0; i < filesToDelete.length; i += batchSize) {
    const batch = filesToDelete.slice(i, i + batchSize);

    try {
      await Promise.all(
        batch.map((filePath) => {
          if (!fs.existsSync(filePath)) return;
          if (fs.lstatSync(filePath).isDirectory())
            fs.rmSync(filePath, { recursive: true });
          else fs.unlinkSync(filePath);
        })
      );
      deletedCount += batch.length;

      log(
        `Deleted batch ${Math.floor(i / batchSize) + 1}: ${batch.length} files`
      );
    } catch {
      // If batch fails, try individual files sync
      for (const filePath of batch) {
        try {
          fs.unlinkSync(filePath);
          deletedCount++;
        } catch (fileErr) {
          failedCount++;
          log(`Failed to delete ${filePath}: ${fileErr.message}`);
        }
      }
    }
  }

  return { deletedCount, failedCount };
}

async function runCleanup() {
  const { PrismaClient } = require("@prisma/client");
  const prisma = new PrismaClient();

  try {
    const configuredGraceMs = Number(process.env.ORPHAN_CLEANUP_GRACE_MS);
    const graceMs =
      Number.isFinite(configuredGraceMs) && configuredGraceMs >= 0
        ? configuredGraceMs
        : DEFAULT_ORPHAN_GRACE_MS;

    log("Sweeping orphan vectors from vector DB...");
    await sweepOrphanVectors(prisma, graceMs);

    // These queries intentionally bypass model helpers that convert database
    // errors into empty arrays. An empty snapshot is safe only when it was
    // returned by a successful query.
    const { parsedFiles, documents } = await loadCleanupReferences(prisma);
    const knownFiles = new Set(parsedFiles.map((f) => slugify(f.filename)));
    const dbDocpaths = new Set(documents.map((d) => d.docpath));
    const referencedOriginals = new Set();
    for (const d of documents) {
      const meta = safeJsonParse(d.metadata, {}) || {};
      if (meta.originalFilePath) referencedOriginals.add(meta.originalFilePath);
    }

    const orphanCandidates = [];

    if (fs.existsSync(directUploadsPath)) {
      const filesInDirectUploadsPath = fs.readdirSync(directUploadsPath);
      for (const file of filesInDirectUploadsPath) {
        if (knownFiles.has(file)) continue;
        orphanCandidates.push(path.resolve(directUploadsPath, file));
      }
    }

    // Clean orphaned source JSONs in custom-documents/ that no longer have a
    // workspace_documents row (deleted documents leave their JSON behind).
    const customDocsDir = path.join(
      storageRoot,
      "documents",
      "custom-documents"
    );
    if (fs.existsSync(customDocsDir)) {
      for (const file of fs.readdirSync(customDocsDir)) {
        if (!file.endsWith(".json")) continue;
        const docpath = `custom-documents/${file}`;
        if (dbDocpaths.has(docpath)) continue;
        orphanCandidates.push(path.join(customDocsDir, file));
      }
    }

    // Clean orphaned preserved originals in original-documents/ that no
    // workspace document references in metadata.originalFilePath.
    const originalsDir = path.join(storageRoot, "original-documents");
    if (fs.existsSync(originalsDir)) {
      for (const file of fs.readdirSync(originalsDir)) {
        const rel = `original-documents/${file}`;
        if (referencedOriginals.has(rel)) continue;
        orphanCandidates.push(path.join(originalsDir, file));
      }
    }

    const filesToDelete = findMatureOrphans(orphanCandidates, {
      graceMs,
    });

    if (filesToDelete.length === 0) return; // No orphaned files to delete
    log(`Found ${filesToDelete.length} orphaned files to delete`);
    const { deletedCount, failedCount } = await batchDeleteFiles(filesToDelete);
    log(`Deleted ${deletedCount} orphaned files`);
    if (failedCount > 0) log(`Failed to delete ${failedCount} files`);
  } catch (e) {
    console.error(e);
    log(`errored with ${e.message}`);
  } finally {
    await prisma.$disconnect();
    conclude();
  }
}

if (require.main === module) runCleanup();

module.exports = { runCleanup, sweepOrphanVectors };
