const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  findMatureOrphans,
  findOrphanVectorRows,
  loadCleanupReferences,
} = require("../../jobs/cleanup-orphan-documents-utils");
const { withWorkspaceDocumentId } = require("../../jobs/embedding-worker-utils");

describe("cleanup orphan document safeguards", () => {
  it("fails closed when a document reference query fails", async () => {
    const prisma = {
      workspace_parsed_files: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      workspace_documents: {
        findMany: jest.fn().mockRejectedValue(new Error("database locked")),
      },
    };

    await expect(loadCleanupReferences(prisma)).rejects.toThrow(
      "database locked"
    );
  });

  it("does not classify recently written files as mature orphans", () => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "cleanup-orphan-documents-")
    );
    const recentFile = path.join(directory, "recent.json");
    const oldFile = path.join(directory, "old.json");
    fs.writeFileSync(recentFile, "{}");
    fs.writeFileSync(oldFile, "{}");

    try {
      const now = Date.now();
      fs.utimesSync(recentFile, new Date(now), new Date(now));
      fs.utimesSync(
        oldFile,
        new Date(now - 86_400_000),
        new Date(now - 86_400_000)
      );

      expect(
        findMatureOrphans([recentFile, oldFile], {
          now,
          graceMs: 60 * 60 * 1000,
        })
      ).toEqual([oldFile]);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("preserves vectors without a verified document identity", () => {
    const now = Date.now();
    expect(
      findOrphanVectorRows(
        [
          { id: "legacy-vector" },
          {
            id: "recent-deleted-vector",
            workspaceDocId: "deleted-doc",
            vectorCreatedAt: new Date(now).toISOString(),
          },
          {
            id: "old-deleted-vector",
            workspaceDocId: "deleted-doc",
            vectorCreatedAt: new Date(now - 86_400_000).toISOString(),
          },
          {
            id: "live-vector",
            workspaceDocId: "live-doc",
            vectorCreatedAt: new Date(now - 86_400_000).toISOString(),
          },
        ],
        new Set(["live-doc"]),
        { now, graceMs: 60 * 60 * 1000 }
      )
    ).toEqual(["old-deleted-vector"]);
  });

  it("stamps native worker payloads with their document identity", () => {
    expect(
      withWorkspaceDocumentId({ title: "Manual", pageContent: "text" }, "doc-1")
    ).toEqual({
      title: "Manual",
      pageContent: "text",
      workspaceDocId: "doc-1",
    });
  });
});
