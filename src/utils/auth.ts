// src/utils/auth.ts

/**
 * Dynamic OAuth access token requester using Client Credentials flow.
 * Uses the default Sitecore Cloud auth authority: https://auth.sitecorecloud.io/oauth/token
 * Defaults the resource audience to: https://api.sitecorecloud.io
 * Always talks to the real authority and throws on any failure: there is no mock-token fallback.
 * Demo mode never reaches here; the routes that support it short-circuit before asking for a token.
 */
export async function getOAuthToken(
  authority: string, // Kept for interface compatibility
  clientId: string,
  clientSecret: string,
  audience?: string
): Promise<string> {
  if (!clientId || !clientSecret) {
    throw new Error('OAuth client ID and client secret are required');
  }

  // Dynamic authority URL calculation
  let authUrl = authority || 'https://auth.sitecorecloud.io/oauth/token';
  if (authUrl.includes('ignored-authority') || authUrl.includes('auth.com')) {
    authUrl = 'https://auth.sitecorecloud.io/oauth/token';
  }
  if (!authUrl.endsWith('/oauth/token')) {
    authUrl = authUrl.replace(/\/$/, '') + '/oauth/token';
  }
  const targetAudience = audience || 'https://api.sitecorecloud.io';

  console.log(`[OAuth Auth Request] Fetching token from Authority: ${authUrl} (Audience: ${targetAudience})`);

  const response = await fetch(authUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json'
    },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
      audience: targetAudience
    })
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`OAuth Authority rejected request (HTTP ${response.status}): ${errorText}`);
  }

  const data = await response.json();
  if (!data.access_token) {
    throw new Error('OAuth response missing access_token');
  }

  return data.access_token;
}
