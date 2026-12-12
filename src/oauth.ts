
interface OAuthEnv {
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

const REDIRECT_URI =
  "https://youtube-viral-mcp.comotsmile.workers.dev/oauth/google/callback";

const GOOGLE_AUTH_URL =
  "https://accounts.google.com/o/oauth2/v2/auth";

const GOOGLE_TOKEN_URL =
  "https://oauth2.googleapis.com/token";

const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/yt-analytics.readonly",
  "https://www.googleapis.com/auth/youtube.readonly",
];

function randomHex(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function createCodeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );

  const bytes = new Uint8Array(digest);
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

async function encryptionKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(secret),
  );

  return crypto.subtle.importKey(
    "raw",
    digest,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
}

async function encryptToken(
  token: string,
  secret: string,
): Promise<string> {
  const key = await encryptionKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));

  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(token),
  );

  return `${toBase64(iv)}.${toBase64(new Uint8Array(encrypted))}`;
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function decryptToken(
  encryptedToken: string,
  secret: string,
): Promise<string> {
  const parts = encryptedToken.split(".");

  if (parts.length !== 2) {
    throw new Error("Invalid encrypted token format");
  }

  const iv = fromBase64(parts[0]);
  const ciphertext = fromBase64(parts[1]);

  if (iv.length !== 12) {
    throw new Error("Invalid encryption IV");
  }

  const key = await encryptionKey(secret);

  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    key,
    ciphertext,
  );

  return new TextDecoder().decode(decrypted);
}

export async function startGoogleOAuth(
  env: OAuthEnv,
): Promise<string> {
  const state = randomHex(32);
  const codeVerifier = randomHex(32);
  const codeChallenge = await createCodeChallenge(codeVerifier);

  await env.YOUTUBE_ANALYTICS_KV.put(
    `oauth_state:${state}`,
    JSON.stringify({ codeVerifier }),
    { expirationTtl: 600 },
  );

  const url = new URL(GOOGLE_AUTH_URL);

  url.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
  url.searchParams.set("redirect_uri", REDIRECT_URI);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_SCOPES.join(" "));
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");

  return url.toString();
}

export async function handleGoogleCallback(
  request: Request,
  env: OAuthEnv,
): Promise<Response> {
  const url = new URL(request.url);

  const error = url.searchParams.get("error");
  if (error) {
    return new Response(
      "Google authorization was not completed. You can close this page.",
      { status: 400 },
    );
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");

  if (!code || !state || !/^[a-f0-9]{64}$/.test(state)) {
    return new Response("Invalid OAuth callback.", { status: 400 });
  }

  const stateKey = `oauth_state:${state}`;
  const savedState = await env.YOUTUBE_ANALYTICS_KV.get(stateKey);

  if (!savedState) {
    return new Response(
      "OAuth state is invalid or expired. Start login again from Claude.",
      { status: 400 },
    );
  }

  let codeVerifier: string;

  try {
    const saved = JSON.parse(savedState) as {
      codeVerifier?: string;
    };

    if (
      typeof saved.codeVerifier !== "string" ||
      !/^[a-f0-9]{64}$/.test(saved.codeVerifier)
    ) {
      throw new Error("Invalid PKCE verifier");
    }

    codeVerifier = saved.codeVerifier;
  } catch {
    return new Response("Invalid OAuth state data.", { status: 400 });
  }

  // State is one-time use.
  await env.YOUTUBE_ANALYTICS_KV.delete(stateKey);

  const body = new URLSearchParams({
    code,
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
    redirect_uri: REDIRECT_URI,
    grant_type: "authorization_code",
    code_verifier: codeVerifier,
  });

  const tokenResponse = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });

  if (!tokenResponse.ok) {
    const errorBody = await tokenResponse.json() as {
      error?: string;
      error_description?: string;
    };

    const safeError = errorBody.error ?? "unknown_error";
    const safeDescription = errorBody.error_description ?? "No description provided.";

    return new Response(
      `Google token exchange failed: ${safeError} - ${safeDescription}`,
      {
        status: 502,
        headers: { "Cache-Control": "no-store" },
      },
    );
  }

  const tokens = (await tokenResponse.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
  };

  if (!tokens.refresh_token) {
    return new Response(
      "Google did not return a refresh token. Revoke this app's access in your Google Account and start login again.",
      { status: 400 },
    );
  }

  const encrypted = await encryptToken(
    tokens.refresh_token,
    env.OAUTH_STATE_SECRET,
  );

  await env.YOUTUBE_ANALYTICS_KV.put(
    "google:refresh_token",
    encrypted,
  );

  return new Response(
    "<!doctype html><html><body><h2>Google authorization successful</h2><p>Your YouTube Analytics account is connected. You can close this page and return to Claude.</p></body></html>",
    {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    },
  );
}

export async function getGoogleAccessToken(
  env: OAuthEnv,
): Promise<string> {
  const encryptedToken =
    await env.YOUTUBE_ANALYTICS_KV.get("google:refresh_token");

  if (!encryptedToken) {
    throw new Error("Google account is not connected.");
  }

  const refreshToken = await decryptToken(
    encryptedToken,
    env.OAUTH_STATE_SECRET,
  );

  const body = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });

  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });

  if (!response.ok) {
    throw new Error("Google access token refresh failed.");
  }

  const tokens = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
  };

  if (!tokens.access_token) {
    throw new Error("Google did not return an access token.");
  }

  if (tokens.refresh_token) {
    const encrypted = await encryptToken(
      tokens.refresh_token,
      env.OAUTH_STATE_SECRET,
    );

    await env.YOUTUBE_ANALYTICS_KV.put(
      "google:refresh_token",
      encrypted,
    );
  }

  return tokens.access_token;
}

export async function getMyChannelAnalytics(
  env: OAuthEnv,
  startDate: string,
  endDate: string,
): Promise<unknown> {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(startDate) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(endDate) ||
    startDate > endDate
  ) {
    throw new Error("Invalid analytics date range.");
  }

  const accessToken = await getGoogleAccessToken(env);

  const params = new URLSearchParams({
    ids: "channel==MINE",
    startDate,
    endDate,
    metrics: [
      "views",
      "estimatedMinutesWatched",
      "averageViewDuration",
      "averageViewPercentage",
      "likes",
      "comments",
      "subscribersGained",
      "subscribersLost",
    ].join(","),
  });

  const response = await fetch(
    `https://youtubeanalytics.googleapis.com/v2/reports?${params}`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `YouTube Analytics API error (${response.status}): ${errorText.slice(0, 1000)}`,
    );
  }

  return await response.json();
}
