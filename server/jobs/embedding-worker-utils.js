function withWorkspaceDocumentId(data, docId) {
  return { ...data, workspaceDocId: docId };
}

module.exports = { withWorkspaceDocumentId };
