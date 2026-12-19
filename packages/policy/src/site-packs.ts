import type {
  RealWebSiteId,
  SeatPolicyConfig,
  SitePolicyRule,
} from '@batonpass/protocol';
import { DEFAULT_MAX_INSPECTABLE_BODY_BYTES } from './policy-engine.js';

const GITHUB_SITE_RULE: SitePolicyRule = {
  siteId: 'github',
  allowedOrigins: [],
  allowedHosts: [
    'github.com',
    '*.github.com',
    '*.githubusercontent.com',
    '*.githubassets.com',
  ],
  allowedSchemes: ['https', 'http'],
  readEndpoints: [
    { method: 'GET', pathPrefix: '/' },
    { method: 'HEAD', pathPrefix: '/' },
    { method: 'OPTIONS', pathPrefix: '/' },
  ],
  writeEndpoints: [
    {
      operationId: 'github.issue_comment.create',
      method: 'POST',
      pathPattern: '/*/*/issue_comments',
      hostPatterns: ['github.com'],
      contentTypes: [
        'application/json',
        'application/x-www-form-urlencoded',
        'multipart/form-data',
      ],
      allowedFields: [],
      payloadMode: 'json_summary',
      risk: 'R3',
      summaryPrefix: 'GitHub Comment',
    },
    {
      operationId: 'github.issue.create',
      method: 'POST',
      pathPattern: '/*/*/issues',
      hostPatterns: ['github.com'],
      contentTypes: [
        'application/json',
        'application/x-www-form-urlencoded',
        'multipart/form-data',
      ],
      allowedFields: [],
      payloadMode: 'json_summary',
      risk: 'R3',
      summaryPrefix: 'GitHub Create Issue',
    },
    {
      operationId: 'github.api.issue_comment.create',
      method: 'POST',
      pathPattern: '/repos/*/*/issues/*/comments',
      hostPatterns: ['api.github.com'],
      contentTypes: ['application/json'],
      allowedFields: ['body'],
      requiredFields: ['body'],
      payloadMode: 'strict_flat',
      risk: 'R3',
      summaryPrefix: 'GitHub API Comment',
    },
    {
      operationId: 'github.api.issue.create',
      method: 'POST',
      pathPattern: '/repos/*/*/issues',
      hostPatterns: ['api.github.com'],
      contentTypes: ['application/json'],
      allowedFields: [],
      payloadMode: 'json_summary',
      risk: 'R3',
      summaryPrefix: 'GitHub API Create Issue',
    },
  ],
};

const NOTION_PRIMARY_HOSTS = [
  'notion.so',
  '*.notion.so',
  'notion.com',
  '*.notion.com',
  '*.notion.site',
];

const NOTION_SITE_RULE: SitePolicyRule = {
  siteId: 'notion',
  allowedOrigins: [],
  allowedHosts: [
    'notion.so',
    '*.notion.so',
    'notion.com',
    '*.notion.com',
    '*.notion.site',
    '*.notion-static.com',
    '*.notionusercontent.com',
    '*.ctfassets.net',
    's3.us-west-2.amazonaws.com',
    'prod-files-secure.s3.us-west-2.amazonaws.com',
    '*.cloudfront.net',
    'fonts.googleapis.com',
    'fonts.gstatic.com',
    'cdn.jsdelivr.net',
    'unpkg.com',
  ],
  allowedSchemes: ['https', 'http'],
  readEndpoints: [
    // S3, CloudFront, Contentful, and CDN hosts are strictly read-only GET/HEAD/OPTIONS
    { method: 'GET', pathPrefix: '/' },
    { method: 'HEAD', pathPrefix: '/' },
    { method: 'OPTIONS', pathPrefix: '/' },
  ],
  // Explicitly verified Notion read-only RPC POSTs (scoped strictly to Notion primary hosts)
  readPostEndpoints: [
    { operationId: 'notion.loadCachedPageChunk', pathPattern: '/api/v3/loadCachedPageChunk*', hostPatterns: NOTION_PRIMARY_HOSTS },
    { operationId: 'notion.getPublicPageData', pathPattern: '/api/v3/getPublicPageData', hostPatterns: NOTION_PRIMARY_HOSTS },
    { operationId: 'notion.getRecordValues', pathPattern: '/api/v3/getRecordValues', hostPatterns: NOTION_PRIMARY_HOSTS },
    { operationId: 'notion.queryCollection', pathPattern: '/api/v3/queryCollection*', hostPatterns: NOTION_PRIMARY_HOSTS },
    { operationId: 'notion.syncRecordValues', pathPattern: '/api/v3/syncRecordValues*', hostPatterns: NOTION_PRIMARY_HOSTS },
    { operationId: 'notion.getSpaces', pathPattern: '/api/v3/getSpaces', hostPatterns: NOTION_PRIMARY_HOSTS },
    { operationId: 'notion.getUserSharedPages', pathPattern: '/api/v3/getUserSharedPages*', hostPatterns: NOTION_PRIMARY_HOSTS },
    { operationId: 'notion.getBacklinksForBlock', pathPattern: '/api/v3/getBacklinksForBlock', hostPatterns: NOTION_PRIMARY_HOSTS },
    { operationId: 'notion.getPublicSpaceData', pathPattern: '/api/v3/getPublicSpaceData', hostPatterns: NOTION_PRIMARY_HOSTS },
    { operationId: 'notion.getClientExperiments', pathPattern: '/api/v3/getClientExperiments', hostPatterns: NOTION_PRIMARY_HOSTS },
  ],
  writeEndpoints: [
    {
      operationId: 'notion.saveTransactions',
      method: 'POST',
      pathPattern: '/api/v3/saveTransactions*',
      hostPatterns: NOTION_PRIMARY_HOSTS,
      contentTypes: ['application/json'],
      allowedFields: [],
      payloadMode: 'json_summary',
      risk: 'R3',
      summaryPrefix: 'Notion Save Transactions',
    },
    {
      operationId: 'notion.submitTransaction',
      method: 'POST',
      pathname: '/api/v3/submitTransaction',
      hostPatterns: NOTION_PRIMARY_HOSTS,
      contentTypes: ['application/json'],
      allowedFields: [],
      payloadMode: 'json_summary',
      risk: 'R3',
      summaryPrefix: 'Notion Submit Transaction',
    },
  ],
};

const FIGMA_SITE_RULE: SitePolicyRule = {
  siteId: 'figma',
  allowedOrigins: [],
  allowedHosts: [
    'figma.com',
    '*.figma.com',
    '*.sanity.io',
    '*.cloudfront.net',
    'fonts.googleapis.com',
    'fonts.gstatic.com',
  ],
  // Explicitly block known pure tracking/marketing subdomains under *.figma.com
  deniedHosts: ['sprig.figma.com', 'marketing.figma.com'],
  allowedSchemes: ['https', 'http'],
  readEndpoints: [
    { method: 'GET', pathPrefix: '/' },
    { method: 'HEAD', pathPrefix: '/' },
    { method: 'OPTIONS', pathPrefix: '/' },
  ],
  /**
   * Honest security boundary: Figma public canvas & realtime engine require multiplayer
   * WebSockets to `wss://www.figma.com` and official realtime subdomains (`wss://*.figma.com`).
   * Excluded tracking subdomains (`sprig.figma.com`, `marketing.figma.com`) and third-party
   * CDNs (`*.sanity.io`, `*.cloudfront.net`) remain denied, and all WS are blocked when tainted.
   */
  allowedWebSocketHosts: ['www.figma.com', '*.figma.com'],
  writeEndpoints: [
    {
      operationId: 'figma.comment.create',
      method: 'POST',
      pathPattern: '/api/file/*/comments',
      hostPatterns: ['www.figma.com', 'figma.com', 'api.figma.com'],
      contentTypes: ['application/json'],
      allowedFields: [],
      payloadMode: 'json_summary',
      risk: 'R3',
      summaryPrefix: 'Figma Comment',
    },
    {
      operationId: 'figma.files.post',
      method: 'POST',
      pathPattern: '/api/files/*',
      hostPatterns: ['www.figma.com', 'figma.com', 'api.figma.com'],
      contentTypes: ['application/json'],
      allowedFields: [],
      payloadMode: 'json_summary',
      risk: 'R3',
      summaryPrefix: 'Figma File Write',
    },
    {
      operationId: 'figma.files.put',
      method: 'PUT',
      pathPattern: '/api/files/*',
      hostPatterns: ['www.figma.com', 'figma.com', 'api.figma.com'],
      contentTypes: ['application/json'],
      allowedFields: [],
      payloadMode: 'json_summary',
      risk: 'R3',
      summaryPrefix: 'Figma File Update',
    },
    {
      operationId: 'figma.files.delete',
      method: 'DELETE',
      pathPattern: '/api/files/*',
      hostPatterns: ['www.figma.com', 'figma.com', 'api.figma.com'],
      contentTypes: ['application/json'],
      allowedFields: [],
      payloadMode: 'json_summary',
      risk: 'R4',
      summaryPrefix: 'Figma File Delete',
    },
  ],
};

/**
 * Human-only identity provider & human-verification challenge rule (`humanOnly: true`).
 * ONLY active when `allowHumanBypassWriteGate === true` AND `actorState === 'Human'`.
 * 100% denied in Agent / TakingOver / Reconciling / Paused / undefined states.
 */
export const HUMAN_ONLY_AUTH_RULE: SitePolicyRule = {
  siteId: 'human-auth-idp',
  humanOnly: true,
  allowedOrigins: [],
  allowedHosts: [
    'accounts.google.com',
    'apis.google.com',
    '*.gstatic.com',
    '*.googleusercontent.com',
    'appleid.apple.com',
    'appleid.cdn-apple.com',
    'challenges.cloudflare.com',
  ],
  allowedSchemes: ['https'],
  readEndpoints: [
    { method: 'GET', pathPrefix: '/' },
    { method: 'HEAD', pathPrefix: '/' },
    { method: 'OPTIONS', pathPrefix: '/' },
  ],
  writeEndpoints: [],
};

/**
 * Primary interactive hosts per site pack where Human takeover is permitted to perform
 * independent login/editing (keeps static CDNs, S3, CloudFront, and telemetry strictly read-only even in Human mode).
 */
export const HUMAN_WRITABLE_HOSTS_BY_SITE: Record<string, readonly string[]> = {
  github: ['github.com', 'api.github.com'],
  notion: NOTION_PRIMARY_HOSTS,
  figma: ['figma.com', 'www.figma.com', 'api.figma.com'],
  'human-auth-idp': [
    'accounts.google.com',
    'apis.google.com',
    'appleid.apple.com',
    'challenges.cloudflare.com',
  ],
};

const SITE_RULE_REGISTRY: Record<RealWebSiteId, SitePolicyRule> = {
  github: GITHUB_SITE_RULE,
  notion: NOTION_SITE_RULE,
  figma: FIGMA_SITE_RULE,
};

/**
 * Builds a W3–W4 real-web SeatPolicyConfig for the requested sites (`github`, `notion`, `figma`).
 * - Default-deny outside allowlisted hosts.
 * - Agent mode: strict write gate (only verified read POSTs allow; verified writes -> HOLD; unknown writes -> BLOCK;
 *   Human-only IdP/challenge hosts 100% blocked).
 * - Human takeover mode: `allowHumanBypassWriteGate: true` permits human-driven login & edits
 *   on allowlisted primary site hosts and Human-only IdP/Cloudflare challenge hosts
 *   (still blocks non-allowlisted domains, beacons, and CDN/S3/CloudFront writes).
 */
export function createRealWebPolicy(
  sites: RealWebSiteId[],
  opts?: {
    policyVersion?: string;
    allowHumanBypassWriteGate?: boolean;
    maxInspectableBodyBytes?: number;
  },
): SeatPolicyConfig {
  const unique = Array.from(new Set(sites));
  const rules: SitePolicyRule[] = unique.map((id) => {
    const rule = SITE_RULE_REGISTRY[id];
    if (!rule) {
      throw new Error(`Unknown real-web site pack: "${String(id)}"`);
    }
    return structuredClone(rule);
  });

  const allowHumanBypass = opts?.allowHumanBypassWriteGate ?? true;
  if (allowHumanBypass && unique.length > 0) {
    rules.push(structuredClone(HUMAN_ONLY_AUTH_RULE));
  }

  return {
    policyVersion: opts?.policyVersion ?? `real-web-${unique.join('+') || 'empty'}-v1`,
    mode: 'strict',
    sites: rules,
    allowWebSockets: false,
    allowHumanBypassWriteGate: allowHumanBypass,
    maxInspectableBodyBytes: opts?.maxInspectableBodyBytes ?? DEFAULT_MAX_INSPECTABLE_BODY_BYTES,
  };
}

export const DEFAULT_OPEN_WEB_DENIED_HOSTS: readonly string[] = [
  'sprig.figma.com',
  'marketing.figma.com',
];

/**
 * Builds an `open-web` SeatPolicyConfig (default real-world browsing mode):
 * - Any valid public DNS website works out of the box (HTTPS 443 / WSS 443 / HTTP 80 redirects).
 * - Unconditionally blocks private/loopback/IP literals/Clash 198.18/local suffixes & `deniedHosts`.
 * - Community site packs (`['github', 'notion', 'figma']` by default) overlay exact network-layer
 *   write HOLD rules (Commit Cards) & verified read-POST rules.
 * - Agent mode: blocks cross-site unknown writes, cross-site WebSockets, `sendBeacon`/`ping`,
 *   tainted writes, and high-entropy/secret cross-site subresource GET exfiltration;
 *   user-facing destructive/external clicks on arbitrary sites are gated upfront by Stage A `assessPreClickRisk`.
 * - Human takeover mode: full public HTTPS/WSS freedom while preserving all private/IP/deniedHosts redlines.
 */
export function createOpenWebPolicy(opts?: {
  sitePacks?: RealWebSiteId[];
  deniedHosts?: string[];
  policyVersion?: string;
  allowHumanBypassWriteGate?: boolean;
  maxInspectableBodyBytes?: number;
}): SeatPolicyConfig {
  const packIds = opts?.sitePacks ?? ['github', 'notion', 'figma'];
  const unique = Array.from(new Set(packIds));
  const rules: SitePolicyRule[] = unique.map((id) => {
    const rule = SITE_RULE_REGISTRY[id];
    if (!rule) {
      throw new Error(`Unknown real-web site pack: "${String(id)}"`);
    }
    return structuredClone(rule);
  });

  const deniedHosts = Array.from(
    new Set([...DEFAULT_OPEN_WEB_DENIED_HOSTS, ...(opts?.deniedHosts ?? [])]),
  );

  return {
    policyVersion: opts?.policyVersion ?? `open-web-${unique.join('+') || 'base'}-v1`,
    mode: 'open-web',
    sites: rules,
    deniedHosts,
    allowWebSockets: false,
    allowHumanBypassWriteGate: opts?.allowHumanBypassWriteGate ?? true,
    maxInspectableBodyBytes: opts?.maxInspectableBodyBytes ?? DEFAULT_MAX_INSPECTABLE_BODY_BYTES,
  };
}
