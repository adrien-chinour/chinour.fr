// Relay to Vigie (https://github.com/adrien-chinour/vigie): the browser never sees its address nor the write key.
// VIGIE_URL and VIGIE_KEY are set in Cloudflare Pages, for production only. Without them, batches are dropped.
const MAX_BYTES = 256 * 1024;
const LIMIT = 120;
const WINDOW = 600_000;

// Per isolate, so approximate: enough to slow down one noisy client. The address is neither stored nor sent.
let since = 0;
const counts = new Map();
const limited = (client) => {
  if (Date.now() - since > WINDOW) {
    since = Date.now();
    counts.clear();
  }
  const count = (counts.get(client) ?? 0) + 1;
  counts.set(client, count);
  return count > LIMIT;
};

const answer = (status) => new Response(null, { status });

export async function onRequestPost({ request, env }) {
  if (!env.VIGIE_URL || !env.VIGIE_KEY) return answer(204);
  if (request.headers.get("Origin") !== new URL(request.url).origin) return answer(403);
  if (limited(request.headers.get("CF-Connecting-IP") ?? "")) return answer(429);
  if (Number(request.headers.get("Content-Length")) > MAX_BYTES) return answer(413);
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_BYTES) return answer(413);

  let batch;
  try {
    batch = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return answer(400);
  }
  if (typeof batch !== "object" || batch === null || Array.isArray(batch)) return answer(400);

  try {
    const res = await fetch(`${env.VIGIE_URL.replace(/\/$/, "")}/ingest/v1`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.VIGIE_KEY}` },
      body: JSON.stringify({ ...batch, source: "browser" }),
      signal: AbortSignal.timeout(2_000),
    });
    await res.body?.cancel();
    // 503: the browser keeps its batch and tries again later.
    return answer(res.ok ? 202 : res.status === 400 || res.status === 413 ? res.status : 503);
  } catch {
    return answer(503);
  }
}
