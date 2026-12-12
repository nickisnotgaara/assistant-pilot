import { DatabaseSync } from "node:sqlite";

const issuer = "https://me.singularity-app.com";
const endpoint = "https://mcp.singularity-app.com/mcp";
const refreshing = new Map();

function authorization(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare("SELECT store_key, store_json FROM mcp_oauth_stores WHERE store_key GLOB 'singularity-*'").all();
    if (rows.length !== 1) throw Error("Ambiguous OAuth store");
    const row = rows[0];
    const store = JSON.parse(row.store_json);
    if (!store.tokens?.access_token || [store.tokensAuthorizationServerUrl, store.tokens.issuer, store.clientInformation?.issuer]
      .some((value) => value && value !== issuer)) throw Error("Invalid OAuth store");
    return { row, store };
  } finally {
    db.close();
  }
}

async function renew(path, previous, fetch) {
  const { row, store } = authorization(path);
  if (store.tokens.access_token !== previous) return;
  const client_id = store.clientInformation?.client_id;
  const refresh_token = store.tokens.refresh_token;
  if (!client_id || !refresh_token) throw Error("Missing Singularity authorization");
  const response = await fetch(`${issuer}/oauth/token`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(12_000),
    body: new URLSearchParams({ grant_type: "refresh_token", client_id, refresh_token }),
  });
  if (!response.ok) throw Error("Singularity authorization expired");
  const tokens = await response.json();
  if (!tokens.access_token || (tokens.issuer && tokens.issuer !== issuer)) throw Error("Invalid OAuth response");
  store.tokens = { ...store.tokens, ...tokens, refresh_token: tokens.refresh_token || refresh_token };
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("UPDATE mcp_oauth_stores SET store_json=?, updated_at=? WHERE store_key=? AND store_json=?")
      .run(JSON.stringify(store), Date.now(), row.store_key, row.store_json);
  } finally {
    db.close();
  }
}

async function invoke(path, fetch, name, args) {
  const { store } = authorization(path);
  const token = store.tokens.access_token;
  const headers = {
    "Content-Type": "application/json", Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`,
  };
  async function rpc(method, params, id) {
    const response = await fetch(endpoint, {
      method: "POST", headers: { ...headers }, redirect: "error", signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    if (response.status === 401) throw Object.assign(Error("Unauthorized"), { token });
    if (!response.ok) throw Error("MCP request failed");
    if (!id) return;
    const session = response.headers.get("mcp-session-id");
    if (session) headers["Mcp-Session-Id"] = session;
    const raw = await response.text();
    const frames = response.headers.get("content-type")?.includes("text/event-stream")
      ? raw.split(/\r?\n\r?\n/).map((frame) => frame.split(/\r?\n/).filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5)).join("\n")).filter(Boolean)
      : [raw];
    const reply = frames.map((frame) => JSON.parse(frame)).find((value) => value.id === id);
    if (!reply?.result || reply.error || reply.result.isError) throw Error("MCP operation failed");
    return reply.result;
  }
  const init = await rpc("initialize", {
    protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "assistant-pilot", version: "1" },
  }, 1);
  headers["Mcp-Protocol-Version"] = init.protocolVersion;
  await rpc("notifications/initialized", {});
  const result = await rpc("tools/call", { name, arguments: args }, 2);
  return result.structuredContent ?? JSON.parse(result.content[0].text);
}

export function singularityMcp(path, fetch) {
  async function call(name, args) {
    try {
      try {
        return await invoke(path, fetch, name, args);
      } catch (error) {
        if (!error.token) throw error;
        if (!refreshing.has(path)) {
          refreshing.set(path, renew(path, error.token, fetch).finally(() => refreshing.delete(path)));
        }
        await refreshing.get(path);
        return await invoke(path, fetch, name, args);
      }
    } catch {
      throw Error("Singularity не подтвердил запрос. Проверь подключение и состояние задачи.");
    }
  }
  return {
    available() {
      try { return Boolean(authorization(path)); } catch { return false; }
    },
    async request(resource, { method = "GET", body, query } = {}) {
      const id = resource.split("/")[2];
      if (method === "POST") return { data: await call("task_create", body) };
      if (method === "PATCH") return { data: await call("task_update", { id, ...body }) };
      if (id) return { data: await call("task_get", { id }) };
      const data = await call(resource === "/project" ? "project_list" : "task_list", query);
      return { data };
    },
  };
}
