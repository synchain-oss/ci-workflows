// The few GitHub calls the tool needs. Step one only creates a reader, and its token is read-only.
// Nothing here can close, edit or delete an issue.
// Errors name the call and the status only, never a response body: public logs are readable by anyone.
import { parseTemplate, vocabularyLabels } from "./rules.mjs";

const MAX_PAGES = 50;

function client({ token, repo, baseUrl = process.env.GITHUB_API_URL || "https://api.github.com", fetchImpl = fetch }) {
  if (!token) throw new Error("GH_TOKEN is not set");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) throw new Error("Invalid repository name");
  return async function request(method, path, { body, missing } = {}) {
    let response;
    try {
      response = await fetchImpl(`${baseUrl}/repos/${repo}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`, accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28", "user-agent": "issue-triage",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new Error(`GitHub ${method} ${path.split("?")[0]}: no response`);
    }
    if (response.status === 404 && missing !== undefined) return missing;
    if (!response.ok) throw new Error(`GitHub ${method} ${path.split("?")[0]}: HTTP ${response.status}`);
    if (response.status === 204) return null;
    // The parser's own message quotes the text it could not read.
    try { return await response.json(); } catch { throw new Error(`GitHub ${method} ${path.split("?")[0]}: invalid response`); }
  };
}

export const toIssue = (row) => ({
  number: row.number,
  title: row.title ?? "",
  body: row.body ?? "",
  author: { login: row.user?.login ?? "", association: row.author_association, type: row.user?.type },
  labels: row.labels.map((label) => (typeof label === "string" ? label : label.name)),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  state: row.state,
  isPullRequest: Boolean(row.pull_request),
});

export function createReader(options) {
  const request = client(options);
  /** Reads page after page until one is short or `enough(rows)` says so. */
  async function pages(path, enough = () => false, maxPages = MAX_PAGES) {
    const all = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const rows = await request("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      if (!Array.isArray(rows)) throw new Error("GitHub returned an unexpected list");
      all.push(...rows);
      if (rows.length < 100 || enough(rows)) return all;
    }
    throw new Error(`GitHub GET ${path.split("?")[0]}: more than ${maxPages} pages`);
  }
  const file = async (path) => {
    const row = await request("GET", `/contents/${path.split("/").map(encodeURIComponent).join("/")}`);
    return Buffer.from(row.content, "base64").toString("utf8");
  };
  return {
    isPrivate: async () => (await request("GET", "")).private !== false,
    issue: async (number) => toIssue(await request("GET", `/issues/${number}`)),
    timeline: (number) => pages(`/issues/${number}/timeline`),
    openIssues: async () => (await pages("/issues?state=open&sort=created&direction=desc")).map(toIssue),
    /** Issues created at or after `since`, newest first. */
    issuesCreatedSince: async (since) => {
      const old = (row) => Date.parse(row.created_at) < since;
      return (await pages("/issues?state=all&sort=created&direction=desc", (rows) => rows.some(old)))
        .filter((row) => !old(row)).map(toIssue);
    },
    commentsSince: (since) => pages(`/issues/comments?since=${encodeURIComponent(new Date(since).toISOString())}`),
    labelExists: async (name) => (await request("GET", `/labels/${encodeURIComponent(name)}`, { missing: null })) !== null,
    /** No `ref`: always the default branch, which outsiders cannot change. */
    vocabulary: async () => {
      const text = (await file(".github/labels.json")).replace(/^\uFEFF/, "");
      let manifest;
      try { manifest = JSON.parse(text); } catch { throw new Error(".github/labels.json is not valid JSON"); }
      const labels = vocabularyLabels(manifest);
      if (!labels.length) throw new Error(".github/labels.json lists no labels");
      return labels;
    },
    templates: async () => {
      const entries = await request("GET", "/contents/.github/ISSUE_TEMPLATE", { missing: [] });
      const paths = entries.filter(({ type, name }) => type === "file" && /\.(ya?ml|md)$/i.test(name) &&
        !/^config\.ya?ml$/i.test(name)).map(({ path }) => path);
      return Promise.all(paths.map(async (path) => parseTemplate(await file(path))));
    },
  };
}

export function createWriter(options) {
  const request = client(options);
  return {
    addLabels: (number, labels) => request("POST", `/issues/${number}/labels`, { body: { labels } }),
    removeLabel: (number, name) => request("DELETE", `/issues/${number}/labels/${encodeURIComponent(name)}`, { missing: null }),
    comment: (number, body) => request("POST", `/issues/${number}/comments`, { body: { body } }),
  };
}
