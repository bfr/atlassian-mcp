// Reads and validates settings from environment variables.
// Never throws: problems are collected so the server can still start and explain them to the user.

const DEFAULT_ALLOWED_HOST = /\.atlassian\.net$/i;

/** Turn a site URL into a normalised base URL (origin + path, no trailing slash), or report why not. */
export function parseBaseUrl(raw, name, allowedHosts = []) {
  if (!raw) return { error: `${name} is not set` };
  let url;
  try {
    url = new URL(String(raw).trim());
  } catch {
    return { error: `${name} is not a valid URL` };
  }
  if (url.protocol !== 'https:') return { error: `${name} must start with https://` };
  if (url.username || url.password) return { error: `${name} must not contain a user name or password` };
  if (url.search || url.hash) return { error: `${name} must not contain ? or # parts` };
  const host = url.hostname.toLowerCase();
  if (!DEFAULT_ALLOWED_HOST.test(host) && !allowedHosts.includes(host)) {
    return { error: `${name} host "${host}" is not an *.atlassian.net site (add it to ATLASSIAN_ALLOWED_HOSTS if it is correct)` };
  }
  return { value: url.origin + url.pathname.replace(/\/+$/, '') };
}

export function loadConfig(env = process.env) {
  const problems = [];
  const allowedHosts = (env.ATLASSIAN_ALLOWED_HOSTS || '')
    .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);

  const email = (env.ATLASSIAN_EMAIL || '').trim();
  const token = (env.ATLASSIAN_TOKEN || env.ATLASSIAN_API_TOKEN || '').trim();
  if (!email) problems.push('ATLASSIAN_EMAIL is not set');
  else if (!/^[^\s@:]+@[^\s@:]+$/.test(email)) problems.push('ATLASSIAN_EMAIL does not look like an email address');
  if (!token) problems.push('ATLASSIAN_TOKEN is not set');

  // ATLASSIAN_SITE_URL is the preferred name; JIRA_DOMAIN is accepted for compatibility with the original MCP.
  const site = parseBaseUrl(env.ATLASSIAN_SITE_URL || env.JIRA_DOMAIN, env.ATLASSIAN_SITE_URL ? 'ATLASSIAN_SITE_URL' : 'JIRA_DOMAIN (or ATLASSIAN_SITE_URL)', allowedHosts);
  if (site.error) problems.push(site.error);
  const jiraBase = site.value ? new URL(site.value).origin : null;

  let confluenceBase = null;
  if (env.CONFLUENCE_DOMAIN) {
    const c = parseBaseUrl(env.CONFLUENCE_DOMAIN, 'CONFLUENCE_DOMAIN', allowedHosts);
    if (c.error) problems.push(c.error);
    confluenceBase = c.value || null;
  } else if (jiraBase) {
    confluenceBase = `${jiraBase}/wiki`;
  }

  let storyPointsField = (env.JIRA_STORY_POINTS_FIELD || '').trim() || null;
  if (storyPointsField && !/^customfield_\d+$/.test(storyPointsField)) {
    problems.push('JIRA_STORY_POINTS_FIELD must look like customfield_10016');
    storyPointsField = null;
  }

  const timeoutSec = Number(env.ATLASSIAN_TIMEOUT_SECONDS || 30);

  return {
    ok: problems.length === 0,
    problems,
    email,
    token,
    jiraBase,
    confluenceBase,
    storyPointsField,
    allowWrite: env.ALLOW_WRITE_TOOLS === 'true',
    timeoutMs: Number.isFinite(timeoutSec) && timeoutSec > 0 ? Math.min(timeoutSec, 300) * 1000 : 30000,
  };
}
