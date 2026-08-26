const prisma = require("../../utils/prisma");
const { Workspace } = require("../../models/workspace");
const { WorkspaceUser } = require("../../models/workspaceUsers");
const { User } = require("../../models/user");
const { SystemSettings } = require("../../models/systemSettings");
const { GLOBAL_SLUG, GLOBAL_NAME } = require("./globalWorkspaceConstants");

// The single shared workspace that backs the temporary-chat RAG app.
// All chats run against this workspace; all uploaded documents live here.
// It is hidden from workspace listings and never appears in the sidebar.
// (Constants live in globalWorkspaceConstants.js to avoid a circular import.)

// system_settings flag key guarding the one-time retirement migration.
const MIGRATION_FLAG = "global_workspace_bootstrapped";

/**
 * Returns true when the given workspace object is the ephemeral global workspace.
 * Used to gate chat-history persistence and memory skill registration.
 * @param {object|null|undefined} workspace
 * @returns {boolean}
 */
function isEphemeralWorkspace(workspace) {
  return !!workspace && workspace.slug === GLOBAL_SLUG;
}

/**
 * Idempotently create the system-managed global workspace with a fixed slug.
 * Uses a direct prisma upsert because Workspace.new() derives the slug from the
 * name and appends a random suffix on collision — neither is acceptable here.
 * @returns {Promise<object>} the global workspace row
 */
async function ensureGlobalWorkspace() {
  const defaultSystemPrompt = await SystemSettings.getValueOrFallback(
    { label: "default_system_prompt" },
    SystemSettings.saneDefaultSystemPrompt
  );

  const { workspace } = await Workspace.upsert(
    { slug: GLOBAL_SLUG },
    {
      slug: GLOBAL_SLUG,
      name: GLOBAL_NAME,
      chatMode: "chat",
      openAiPrompt: defaultSystemPrompt,
    },
    {}
  );
  if (!workspace) throw new Error("Failed to ensure global workspace exists");

  // Self-heal a stale/generic base prompt. Historically the row was seeded with
  // the upstream generic prompt and never refreshed (updateData was {}). The
  // RAG-only grounding prompt is the whole point of this fork, so replace the
  // known generic prompt with the sane default — but never clobber a prompt an
  // admin has deliberately customized.
  const genericPromptPattern =
    /^Given the following conversation, relevant context/;
  const needsHeal =
    !workspace.openAiPrompt ||
    genericPromptPattern.test(workspace.openAiPrompt) ||
    workspace.openAiPrompt === "default";
  if (needsHeal && workspace.openAiPrompt !== defaultSystemPrompt) {
    await Workspace.update(workspace.id, { openAiPrompt: defaultSystemPrompt });
    console.log(
      "[GlobalWorkspace] Replaced stale base prompt with the RAG-only sane default."
    );
  }

  return workspace;
}

/**
 * Ensure every existing user is a member of the global workspace so that
 * `validWorkspaceSlug` membership gating passes for non-admin users in
 * multi-user mode. Idempotent — silently skips rows that already exist.
 * @param {object} globalWorkspace
 * @returns {Promise<void>}
 */
async function addAllUsersToGlobalWorkspace(globalWorkspace) {
  const users = await User._where({});
  if (!users.length) return;
  for (const user of users) {
    const existing = await WorkspaceUser.get({
      user_id: user.id,
      workspace_id: globalWorkspace.id,
    });
    if (!existing) await WorkspaceUser.create(user.id, globalWorkspace.id);
  }
}

/**
 * Ensure a single user is a member of the global workspace.
 * Called from the user-creation hook so newly created users can chat.
 * @param {number} userId
 * @param {object} globalWorkspace
 * @returns {Promise<void>}
 */
async function addUserToGlobalWorkspace(userId, globalWorkspace) {
  if (!userId || !globalWorkspace) return;
  const existing = await WorkspaceUser.get({
    user_id: Number(userId),
    workspace_id: globalWorkspace.id,
  });
  if (!existing) await WorkspaceUser.create(userId, globalWorkspace.id);
}

/**
 * One-time migration: retire every workspace that is not the global workspace.
 * Wipes their documents (vectors + workspace_documents rows), threads, parsed
 * files, membership rows, and the workspace row itself. Guarded by a
 * system_settings flag so it only runs once and is safe across restarts.
 * @param {object} globalWorkspace
 * @returns {Promise<void>}
 */
async function retireOldWorkspaces(_globalWorkspace) {
  const already = await SystemSettings.getValueOrFallback(
    { label: MIGRATION_FLAG },
    "false"
  );
  if (already === "true") return;

  const { getVectorDbClass } = require("../../utils/helpers");
  const VectorDb = getVectorDbClass();

  const oldWorkspaces = await prisma.workspaces.findMany({
    where: { slug: { not: GLOBAL_SLUG } },
  });

  for (const ws of oldWorkspaces) {
    try {
      const docs = await prisma.workspace_documents.findMany({
        where: { workspaceId: ws.id },
      });
      for (const doc of docs) {
        try {
          await VectorDb.deleteDocumentFromNamespace(ws.slug, doc.docId);
        } catch {}
        try {
          await prisma.document_vectors.deleteMany({
            where: { docId: doc.docId },
          });
        } catch {}
      }
      try {
        await prisma.workspace_documents.deleteMany({
          where: { workspaceId: ws.id },
        });
      } catch {}
      try {
        await prisma.workspace_threads.deleteMany({
          where: { workspace_id: ws.id },
        });
      } catch {}
      try {
        await prisma.workspace_parsed_files.deleteMany({
          where: { workspaceId: ws.id },
        });
      } catch {}
      try {
        await prisma.workspace_users.deleteMany({
          where: { workspace_id: ws.id },
        });
      } catch {}
      try {
        await prisma.workspace_chats.deleteMany({
          where: { workspaceId: ws.id },
        });
      } catch {}
      try {
        await prisma.workspace_agent_invocations.deleteMany({
          where: { workspace_id: ws.id },
        });
      } catch {}
      try {
        await prisma.workspace_suggested_messages.deleteMany({
          where: { workspaceId: ws.id },
        });
      } catch {}
      try {
        await prisma.prompt_history.deleteMany({
          where: { workspaceId: ws.id },
        });
      } catch {}
      try {
        await prisma.workspace_memories.deleteMany({
          where: { workspaceId: ws.id },
        });
      } catch {}
      try {
        await prisma.workspaces.delete({ where: { id: ws.id } });
      } catch (e) {
        console.error(`Failed to delete workspace ${ws.slug}:`, e.message);
      }
    } catch (e) {
      console.error(`retireOldWorkspaces error for ${ws.slug}:`, e.message);
    }
  }

  await SystemSettings._updateSettings({ [MIGRATION_FLAG]: "true" });
}

/**
 * Bootstraps the global-workspace app shape on server startup:
 *  1. ensure the global workspace exists (idempotent)
 *  2. add every existing user as a member (idempotent)
 *  3. run the one-time retirement of old workspaces (idempotent, guarded)
 * Safe to call on every boot.
 * @returns {Promise<object|null>} the global workspace
 */
async function bootstrapGlobalWorkspace() {
  try {
    const globalWorkspace = await ensureGlobalWorkspace();
    const isMultiUser = await SystemSettings.isMultiUserMode();
    if (isMultiUser) await addAllUsersToGlobalWorkspace(globalWorkspace);
    await retireOldWorkspaces(globalWorkspace);
    return globalWorkspace;
  } catch (e) {
    console.error("bootstrapGlobalWorkspace failed:", e.message);
    return null;
  }
}

module.exports = {
  GLOBAL_SLUG,
  GLOBAL_NAME,
  isEphemeralWorkspace,
  ensureGlobalWorkspace,
  addAllUsersToGlobalWorkspace,
  addUserToGlobalWorkspace,
  retireOldWorkspaces,
  bootstrapGlobalWorkspace,
};
