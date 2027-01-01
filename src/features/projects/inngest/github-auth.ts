import { NonRetriableError } from "inngest";
import { clerkClient } from "@clerk/nextjs/server";

import { convex } from "@/lib/convex-client";

import { api } from "../../../../convex/_generated/api";
import { Id } from "../../../../convex/_generated/dataModel";

/**
 * Confirms the given user owns the requested project before any credentialed
 * work runs. The `userId` travels in the Inngest event payload, so it must
 * never be trusted on its own; ownership is re-checked against the
 * authoritative project record.
 */
export async function assertProjectOwnership(
  internalKey: string,
  projectId: Id<"projects">,
  userId: string,
): Promise<void> {
  const project = await convex.query(api.system.getProjectById, {
    internalKey,
    projectId,
  });

  if (!project || project.ownerId !== userId) {
    throw new NonRetriableError(
      "Unauthorized: user does not own the requested project",
    );
  }
}

/**
 * Resolves the user's GitHub OAuth access token from the server-side Clerk
 * token store. Resolved inside the worker so credentials never enter the
 * Inngest event payload, a step input/output, or a log.
 *
 * A missing token is a terminal error: retrying cannot help, the user must
 * reconnect their GitHub account.
 */
export async function resolveUserGithubToken(userId: string): Promise<string> {
  const client = await clerkClient();
  const tokens = await client.users.getUserOauthAccessToken(userId, "github");
  const token = tokens.data[0]?.token;

  if (!token) {
    throw new NonRetriableError(
      "GitHub account is not connected or the OAuth token is unavailable. Please reconnect your GitHub account.",
    );
  }

  return token;
}
