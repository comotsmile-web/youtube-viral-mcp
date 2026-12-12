
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import {
  startGoogleOAuth,
  handleGoogleCallback,
  getMyChannelAnalytics,
} from "./oauth";

interface Env {
  YOUTUBE_API_KEY: string;
  MCP_ACCESS_TOKEN: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  OAUTH_STATE_SECRET: string;
  YOUTUBE_ANALYTICS_KV: {
    get(key: string): Promise<string | null>;
    put(
      key: string,
      value: string,
      options?: { expirationTtl?: number },
    ): Promise<void>;
    delete(key: string): Promise<void>;
  };
}

interface YouTubeSearchResponse {
  items?: {
    id: { videoId?: string };
    snippet: {
      title: string;
      description: string;
      channelTitle: string;
      channelId: string;
      publishedAt: string;
      thumbnails?: {
        medium?: { url: string };
      };
    };
  }[];
}

interface YouTubeVideosResponse {
  items?: {
    id: string;
    statistics?: {
      viewCount?: string;
      likeCount?: string;
      commentCount?: string;
    };
    contentDetails?: {
      duration?: string;
    };
  }[];
}

function safeCompare(a: string, b: string): boolean {
  let mismatch = a.length ^ b.length;
  const length = Math.max(a.length, b.length);

  for (let i = 0; i < length; i++) {
    mismatch |=
      (a.charCodeAt(i % (a.length || 1)) || 0) ^
      (b.charCodeAt(i % (b.length || 1)) || 0);
  }

  return mismatch === 0;
}

async function youtubeRequest<T>(
  url: URL,
  apiKey: string,
): Promise<T> {
  url.searchParams.set("key", apiKey);

  const response = await fetch(url.toString());

  if (!response.ok) {
    throw new Error(`YouTube API request failed (HTTP ${response.status})`);
  }

  return (await response.json()) as T;
}

function createServer(env: Env) {
  const server = new McpServer({
    name: "YouTube Viral Research MCP Server",
    version: "1.0.0",
  });

  server.registerTool(
    "search_videos",
    {
      description:
        "Search public YouTube videos and retrieve their basic performance statistics.",
      inputSchema: z.object({
        query: z.string().min(1).max(200),
        maxResults: z.number().int().min(1).max(10).default(5),
        order: z
          .enum(["relevance", "date", "viewCount", "rating"])
          .default("relevance"),
      }),
    },
    async ({ query, maxResults, order }) => {
      try {
        const searchUrl = new URL(
          "https://www.googleapis.com/youtube/v3/search",
        );

        searchUrl.searchParams.set("part", "snippet");
        searchUrl.searchParams.set("type", "video");
        searchUrl.searchParams.set("q", query);
        searchUrl.searchParams.set("maxResults", String(maxResults));
        searchUrl.searchParams.set("order", order);

        const searchData =
          await youtubeRequest<YouTubeSearchResponse>(
            searchUrl,
            env.YOUTUBE_API_KEY,
          );

        const videos = searchData.items ?? [];
        const videoIds = videos
          .map((item) => item.id.videoId)
          .filter((id): id is string => Boolean(id));

        if (videoIds.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  query,
                  totalResults: 0,
                  videos: [],
                }),
              },
            ],
          };
        }

        const statsUrl = new URL(
          "https://www.googleapis.com/youtube/v3/videos",
        );

        statsUrl.searchParams.set(
          "part",
          "statistics,contentDetails",
        );
        statsUrl.searchParams.set("id", videoIds.join(","));

        const statsData =
          await youtubeRequest<YouTubeVideosResponse>(
            statsUrl,
            env.YOUTUBE_API_KEY,
          );

        const statsMap = new Map(
          (statsData.items ?? []).map((video) => [
            video.id,
            video,
          ]),
        );

        const results = videos.map((item) => {
          const id = item.id.videoId!;
          const stats = statsMap.get(id);

          return {
            videoId: id,
            title: item.snippet.title,
            description: item.snippet.description,
            channelTitle: item.snippet.channelTitle,
            channelId: item.snippet.channelId,
            publishedAt: item.snippet.publishedAt,
            thumbnail: item.snippet.thumbnails?.medium?.url ?? null,
            url: `https://www.youtube.com/watch?v=${id}`,
            duration: stats?.contentDetails?.duration ?? null,
            views: Number(stats?.statistics?.viewCount ?? 0),
            likes: Number(stats?.statistics?.likeCount ?? 0),
            comments: Number(stats?.statistics?.commentCount ?? 0),
          };
        });

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  query,
                  totalResults: results.length,
                  videos: results,
                  note:
                    "Public YouTube statistics only. These metrics do not guarantee virality.",
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text:
                error instanceof Error
                  ? error.message
                  : "Unknown YouTube API error",
            },
          ],
        };
      }
    },
  );


  server.registerTool(
    "start_google_oauth",
    {
      description:
        "Start Google OAuth authorization to connect the owner's YouTube Analytics account.",
      inputSchema: z.object({}),
    },
    async () => {
      try {
        const loginUrl = await startGoogleOAuth(env);
        return {
          content: [
            {
              type: "text" as const,
              text: "Open this Google authorization link in your browser:\\n" + loginUrl,
            },
          ],
        };
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "Could not start Google authorization.",
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "get_my_channel_analytics",
    {
      description:
        "Retrieve private YouTube channel analytics for a specified date range.",
      inputSchema: z.object({
        startDate: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/),
        endDate: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/),
      }),
    },
    async ({ startDate, endDate }) => {
      try {
        const report = await getMyChannelAnalytics(
          env,
          startDate,
          endDate,
        );

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(report, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text:
                error instanceof Error
                  ? error.message
                  : "Unknown YouTube Analytics error.",
            },
          ],
        };
      }
    },
  );

  return server;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {

    const url = new URL(request.url);

    if (
      url.pathname === "/oauth/google/callback" &&
      request.method === "GET"
    ) {
      try {
        return await handleGoogleCallback(request, env);
      } catch {
        return new Response("OAuth callback failed.", { status: 500 });
      }
    }

    const authorization = request.headers.get("Authorization") ?? "";
    const expected = `Bearer ${env.MCP_ACCESS_TOKEN}`;

    if (!safeCompare(authorization, expected)) {
      return new Response("Unauthorized", {
        status: 401,
        headers: {
          "WWW-Authenticate": 'Bearer realm="YouTube Viral Research MCP"',
          "Content-Type": "text/plain; charset=utf-8",
        },
      });
    }

    const handler = createMcpHandler(() => createServer(env));
    return handler(request, env, ctx);
  },
};

