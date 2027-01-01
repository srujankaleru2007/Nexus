import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NonRetriableError } from "inngest";

import type { Id } from "../../convex/_generated/dataModel";

const GITHUB_TOKEN = "gho_sentinel_github_token_must_never_persist";
const INTERNAL_KEY = "sentinel-internal-key-must-never-persist";
const USER_ID = "user_owner_123";

// --- Mock state shared with the vi.mock factories below ---
let mockUserId: string | null = USER_ID;
let mockToken: string | null = GITHUB_TOKEN;

const mockGetUserOauthAccessToken = vi.fn();
const mockSend = vi.fn();
const mockConvexQuery = vi.fn();
const mockConvexMutation = vi.fn();
const mockOctokitCtor = vi.fn();

const octokitConfig: {
  tree: { tree: Array<Record<string, unknown>> };
  blobError: unknown;
} = {
  tree: { tree: [] },
  blobError: null,
};

vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn(async () => ({ userId: mockUserId })),
  clerkClient: vi.fn(async () => ({
    users: { getUserOauthAccessToken: mockGetUserOauthAccessToken },
  })),
}));

vi.mock("@/inngest/client", () => ({
  inngest: {
    send: (...args: unknown[]) => mockSend(...args),
    createFunction: (config: unknown, trigger: unknown, handler: unknown) => ({
      config,
      trigger,
      handler,
    }),
  },
}));

vi.mock("@/lib/convex-client", () => ({
  convex: {
    query: (...args: unknown[]) => mockConvexQuery(...args),
    mutation: (...args: unknown[]) => mockConvexMutation(...args),
  },
}));

vi.mock("octokit", () => ({
  Octokit: vi.fn().mockImplementation((options: unknown) => {
    mockOctokitCtor(options);
    return {
      rest: {
        git: {
          getTree: vi.fn(async () => ({ data: octokitConfig.tree })),
          getBlob: vi.fn(async () => {
            if (octokitConfig.blobError) throw octokitConfig.blobError;
            return { data: { content: "" } };
          }),
          getRef: vi.fn(async () => ({
            data: { object: { sha: "init_sha" } },
          })),
        },
        users: {
          getAuthenticated: vi.fn(async () => ({
            data: { login: "octocat" },
          })),
        },
        repos: {
          createForAuthenticatedUser: vi.fn(async () => ({
            data: {
              default_branch: "main",
              html_url: "https://github.com/octocat/repo",
            },
          })),
        },
      },
    };
  }),
}));

// Imports must come after the mocks above.
import { POST as importPOST } from "@/app/api/github/import/route";
import { POST as exportPOST } from "@/app/api/github/export/route";
import { importGithubRepo } from "@/features/projects/inngest/import-github-repo";
import { exportToGithub } from "@/features/projects/inngest/export-to-github";
import {
  assertProjectOwnership,
  resolveUserGithubToken,
} from "@/features/projects/inngest/github-auth";
import { sanitizeErrorForLog } from "@/features/projects/inngest/utils";

// --- Helpers -----------------------------------------------------------

type StepLike = {
  run: <T>(id: string, fn: () => Promise<T>) => Promise<T>;
  sleep: (id: string, duration: string) => Promise<void>;
};

type WorkerHandler = (ctx: {
  event: { data: unknown };
  step: StepLike;
}) => Promise<unknown>;

function makeStep() {
  const outputs: unknown[] = [];
  const step: StepLike = {
    run: async <T,>(_id: string, fn: () => Promise<T>) => {
      const result = await fn();
      outputs.push(result);
      return result;
    },
    sleep: async () => {},
  };
  return { step, outputs };
}

function handlerOf(worker: unknown): WorkerHandler {
  return (worker as { handler: WorkerHandler }).handler;
}

function jsonRequest(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function flattenConsole(mocks: Array<{ mock: { calls: unknown[][] } }>): string {
  return mocks
    .flatMap((m) => m.mock.calls)
    .flat()
    .map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg)))
    .join("\n");
}

// --- Tests -------------------------------------------------------------

describe("GitHub credential isolation (#302)", () => {
  const originalInternalKey = process.env.NEXUS_CONVEX_INTERNAL_KEY;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXUS_CONVEX_INTERNAL_KEY = INTERNAL_KEY;

    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    mockUserId = USER_ID;
    mockToken = GITHUB_TOKEN;
    octokitConfig.tree = { tree: [] };
    octokitConfig.blobError = null;

    mockGetUserOauthAccessToken.mockImplementation(async () => ({
      data: mockToken ? [{ token: mockToken }] : [],
    }));
    mockSend.mockResolvedValue({ ids: ["evt_1"] });
    mockConvexMutation.mockResolvedValue("proj_123");
  });

  afterEach(() => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    logSpy.mockRestore();
    if (originalInternalKey === undefined) {
      delete process.env.NEXUS_CONVEX_INTERNAL_KEY;
    } else {
      process.env.NEXUS_CONVEX_INTERNAL_KEY = originalInternalKey;
    }
  });

  describe("route event payloads", () => {
    it("dispatches the import event with userId only — no credentials", async () => {
      const response = await importPOST(
        jsonRequest("http://localhost:3000/api/github/import", {
          url: "https://github.com/octocat/Hello-World",
        }),
      );

      expect(response.status).toBe(200);
      expect(mockSend).toHaveBeenCalledTimes(1);

      const sent = mockSend.mock.calls[0][0] as {
        name: string;
        data: Record<string, unknown>;
      };

      expect(sent.name).toBe("github/import.repo");
      expect(sent.data.owner).toBe("octocat");
      expect(sent.data.repo).toBe("Hello-World");
      expect(sent.data.projectId).toBe("proj_123");
      expect(sent.data.userId).toBe(USER_ID);
      expect(sent.data.githubToken).toBeUndefined();
      expect("internalKey" in sent.data).toBe(false);

      const serialized = JSON.stringify(sent);
      expect(serialized).not.toContain(GITHUB_TOKEN);
      expect(serialized).not.toContain(INTERNAL_KEY);
    });

    it("dispatches the export event with userId only — no credentials", async () => {
      mockConvexQuery.mockResolvedValue({
        _id: "proj_123",
        ownerId: USER_ID,
        name: "My Project",
      });

      const response = await exportPOST(
        jsonRequest("http://localhost:3000/api/github/export", {
          projectId: "proj_123",
          repoName: "my-repo",
        }),
      );

      expect(response.status).toBe(200);
      expect(mockSend).toHaveBeenCalledTimes(1);

      const sent = mockSend.mock.calls[0][0] as {
        name: string;
        data: Record<string, unknown>;
      };

      expect(sent.name).toBe("github/export.repo");
      expect(sent.data.projectId).toBe("proj_123");
      expect(sent.data.userId).toBe(USER_ID);
      expect(sent.data.githubToken).toBeUndefined();
      expect("internalKey" in sent.data).toBe(false);

      const serialized = JSON.stringify(sent);
      expect(serialized).not.toContain(GITHUB_TOKEN);
      expect(serialized).not.toContain(INTERNAL_KEY);
    });
  });

  describe("worker credential helpers", () => {
    it("resolves the OAuth token from the Clerk backend store", async () => {
      await expect(resolveUserGithubToken(USER_ID)).resolves.toBe(GITHUB_TOKEN);
      expect(mockGetUserOauthAccessToken).toHaveBeenCalledWith(
        USER_ID,
        "github",
      );
    });

    it("fails terminally when the OAuth token is missing", async () => {
      mockToken = null;
      await expect(resolveUserGithubToken(USER_ID)).rejects.toThrow(
        NonRetriableError,
      );
    });

    it("rejects a user who does not own the project", async () => {
      mockConvexQuery.mockResolvedValue({
        _id: "proj_123",
        ownerId: "some_other_user",
      });

      await expect(
        assertProjectOwnership(
          INTERNAL_KEY,
          "proj_123" as Id<"projects">,
          USER_ID,
        ),
      ).rejects.toThrow(NonRetriableError);
    });

    it("accepts the project owner", async () => {
      mockConvexQuery.mockResolvedValue({ _id: "proj_123", ownerId: USER_ID });

      await expect(
        assertProjectOwnership(
          INTERNAL_KEY,
          "proj_123" as Id<"projects">,
          USER_ID,
        ),
      ).resolves.toBeUndefined();
    });
  });

  describe("import worker", () => {
    it("resolves the token in-worker and never persists or logs it", async () => {
      mockConvexQuery.mockResolvedValue({
        _id: "proj_123",
        ownerId: USER_ID,
        name: "My Project",
      });
      octokitConfig.tree = {
        tree: [{ type: "blob", path: "src/index.ts", sha: "sha_1" }],
      };
      // Mimics an Octokit error: the token lives on the captured request.
      octokitConfig.blobError = Object.assign(new Error("Bad credentials"), {
        name: "HttpError",
        status: 401,
        request: { headers: { authorization: `token ${GITHUB_TOKEN}` } },
      });

      const { step, outputs } = makeStep();

      await handlerOf(importGithubRepo)({
        event: {
          data: {
            owner: "octocat",
            repo: "Hello-World",
            projectId: "proj_123",
            userId: USER_ID,
          },
        },
        step,
      });

      // Token resolved server-side, from Clerk, using the non-secret userId.
      expect(mockGetUserOauthAccessToken).toHaveBeenCalledWith(
        USER_ID,
        "github",
      );
      expect(mockOctokitCtor).toHaveBeenCalledWith({ auth: GITHUB_TOKEN });
      // Ownership was re-verified against the authoritative project record.
      expect(mockConvexQuery).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          projectId: "proj_123",
          internalKey: INTERNAL_KEY,
        }),
      );

      // No step output carries the token.
      expect(JSON.stringify(outputs)).not.toContain(GITHUB_TOKEN);

      // Nothing written to the console carries the token, even though an
      // Octokit error containing it was raised mid-flight.
      const logged = flattenConsole([errorSpy, warnSpy, logSpy]);
      expect(logged).not.toContain(GITHUB_TOKEN);
      expect(logged).toContain("Failed to import file");
    });

    it("refuses to run when the user does not own the project", async () => {
      mockConvexQuery.mockResolvedValue({
        _id: "proj_123",
        ownerId: "some_other_user",
      });

      const { step } = makeStep();

      await expect(
        handlerOf(importGithubRepo)({
          event: {
            data: {
              owner: "octocat",
              repo: "Hello-World",
              projectId: "proj_123",
              userId: USER_ID,
            },
          },
          step,
        }),
      ).rejects.toThrow(NonRetriableError);

      // No credentialed work happened.
      expect(mockOctokitCtor).not.toHaveBeenCalled();
      expect(mockGetUserOauthAccessToken).not.toHaveBeenCalled();
    });
  });

  describe("export worker", () => {
    it("resolves the token in-worker and never persists or logs it", async () => {
      mockConvexQuery
        .mockResolvedValueOnce({
          _id: "proj_123",
          ownerId: USER_ID,
          name: "My Project",
        })
        .mockResolvedValueOnce([]);

      const { step, outputs } = makeStep();

      // No files to export -> terminal error, but only after ownership was
      // verified and the token was resolved in-worker.
      await expect(
        handlerOf(exportToGithub)({
          event: {
            data: {
              projectId: "proj_123",
              repoName: "my-repo",
              visibility: "private",
              userId: USER_ID,
            },
          },
          step,
        }),
      ).rejects.toThrow(NonRetriableError);

      expect(mockGetUserOauthAccessToken).toHaveBeenCalledWith(
        USER_ID,
        "github",
      );
      expect(mockOctokitCtor).toHaveBeenCalledWith({ auth: GITHUB_TOKEN });

      expect(JSON.stringify(outputs)).not.toContain(GITHUB_TOKEN);
      expect(flattenConsole([errorSpy, warnSpy, logSpy])).not.toContain(
        GITHUB_TOKEN,
      );
    });
  });

  describe("error sanitization", () => {
    it("strips request headers (and tokens) from logged errors", () => {
      const octokitLikeError = Object.assign(new Error("Bad credentials"), {
        name: "HttpError",
        status: 401,
        request: { headers: { authorization: `token ${GITHUB_TOKEN}` } },
        response: { url: `https://api.github.com/?token=${GITHUB_TOKEN}` },
      });

      const sanitized = sanitizeErrorForLog(octokitLikeError);

      expect(sanitized).toContain("status=401");
      expect(sanitized).toContain("Bad credentials");
      expect(sanitized).not.toContain(GITHUB_TOKEN);
      expect(sanitized).not.toContain("authorization");
    });

    it("handles non-object throw values safely", () => {
      expect(sanitizeErrorForLog("boom")).toBe("boom");
      expect(sanitizeErrorForLog(undefined)).toBe("undefined");
    });
  });
});
