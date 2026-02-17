export type WebSearchResult = {
  title: string;
  url: string;
  snippet: string;
};

export type WebSearchRuntimeOptions = {
  timeoutMs?: number;
  retries?: number;
  retryBaseDelayMs?: number;
};

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;

function decodeHtml(value: string): string {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", "\"")
    .replaceAll("&#x27;", "'")
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");
}

function stripTags(value: string): string {
  return decodeHtml(value.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim());
}

function parseDuckDuckGoHtml(html: string): WebSearchResult[] {
  const matches = [...html.matchAll(/<div class="result__body">([\s\S]*?)<\/div>\s*<\/div>/g)];
  const results: WebSearchResult[] = [];

  for (const match of matches) {
    const block = match[1] ?? "";
    const anchor = block.match(/<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!anchor) {
      continue;
    }

    const snippetMatch = block.match(/<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/)
      ?? block.match(/<div[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/div>/);

    const url = decodeHtml(anchor[1]);
    const title = stripTags(anchor[2]);
    const snippet = snippetMatch ? stripTags(snippetMatch[1]) : "";

    if (!url || !title) {
      continue;
    }

    results.push({
      title,
      url,
      snippet,
    });
  }

  return results;
}

function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function shouldKeepUrl(url: string, allowedDomains: string[], blockedDomains: string[]): boolean {
  const hostname = hostnameOf(url);
  if (!hostname) {
    return false;
  }

  if (blockedDomains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`))) {
    return false;
  }

  if (allowedDomains.length === 0) {
    return true;
  }

  return allowedDomains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

function normalizeDomainList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => (typeof item === "string" ? item.trim().toLowerCase() : ""))
    .filter((item) => item.length > 0);
}

export type WebSearchInput = {
  query: string;
  allowedDomains: string[];
  blockedDomains: string[];
  maxResults: number;
};

export function normalizeWebSearchInput(input: unknown): WebSearchInput {
  const asObject = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const queryCandidate = asObject.query ?? asObject.q ?? asObject.search_query ?? asObject.prompt;
  const query = typeof queryCandidate === "string" ? queryCandidate.trim() : "";
  const allowedDomains = normalizeDomainList(asObject.allowed_domains ?? asObject.allowedDomains);
  const blockedDomains = normalizeDomainList(asObject.blocked_domains ?? asObject.blockedDomains);
  const maxResultsRaw = asObject.max_results ?? asObject.maxResults ?? 5;
  const maxResults = Number.isFinite(maxResultsRaw) ? Math.max(1, Math.min(10, Number(maxResultsRaw))) : 5;

  return {
    query,
    allowedDomains,
    blockedDomains,
    maxResults,
  };
}

export function validateWebSearchInput(input: WebSearchInput): void {
  if (input.query.trim().length === 0) {
    throw new Error("missing query");
  }

  if (input.allowedDomains.length > 0 && input.blockedDomains.length > 0) {
    throw new Error("allowed_domains and blocked_domains cannot both be set");
  }
}

async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36",
        "accept-language": "en-US,en;q=0.9",
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function isRetryableFetchError(error: unknown): boolean {
  const message = String(error);
  return (
    message.includes("AbortError")
    || message.includes("timed out")
    || message.includes("ECONNRESET")
    || message.includes("ENOTFOUND")
    || message.includes("EAI_AGAIN")
    || message.includes("network")
  );
}

export async function runWebSearch(input: WebSearchInput, options: WebSearchRuntimeOptions = {}): Promise<WebSearchResult[]> {
  validateWebSearchInput(input);

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retries = Math.max(0, options.retries ?? DEFAULT_RETRIES);
  const retryBaseDelayMs = Math.max(50, options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS);
  const endpoint = `https://duckduckgo.com/html/?q=${encodeURIComponent(input.query)}`;

  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      const response = await fetchWithTimeout(endpoint, timeoutMs);
      if (!response.ok) {
        const retryable = response.status >= 500 || response.status === 429;
        if (!retryable || attempt > retries + 1) {
          throw new Error(`web search upstream returned ${response.status} ${response.statusText}`);
        }
        const delayMs = retryBaseDelayMs * attempt + Math.floor(Math.random() * 120);
        await sleep(delayMs);
        continue;
      }

      const html = await response.text();
      const parsed = parseDuckDuckGoHtml(html);
      return parsed
        .filter((result) => shouldKeepUrl(result.url, input.allowedDomains, input.blockedDomains))
        .slice(0, input.maxResults);
    } catch (error) {
      if (attempt > retries + 1 || !isRetryableFetchError(error)) {
        throw error;
      }
      const delayMs = retryBaseDelayMs * attempt + Math.floor(Math.random() * 120);
      await sleep(delayMs);
    }
  }
}

export function renderWebSearchResultText(query: string, results: WebSearchResult[]): string {
  if (results.length === 0) {
    return `web_search results for "${query}": no results`;
  }

  const lines = [`web_search results for "${query}":`];
  for (let i = 0; i < results.length; i += 1) {
    const result = results[i];
    lines.push(`${i + 1}. ${result.title}`);
    lines.push(`   url: ${result.url}`);
    if (result.snippet.length > 0) {
      lines.push(`   snippet: ${result.snippet}`);
    }
  }

  return lines.join("\n");
}
