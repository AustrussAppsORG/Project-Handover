// Cloudflare Worker: serves the app (ASSETS) plus the handover images in R2.
//
//   PUT /api/images/<sha256>.<ext>   upload
//   GET /images/<sha256>.<ext>       download
//   GET /api/projects                job list from Smartsheet
//
// Images are content-addressed (the key is the SHA-256 of the bytes), so an
// upload can be retried or repeated safely and a URL never changes meaning.
// Job data itself lives in Supabase. There is no passcode (removed
// 2026-10-26): anyone with the link can use the app. The one secret is
// SMARTSHEET_TOKEN, used read-only for the Project Admin sheet.

// PDFs (scope plans) go here too: kept inline they bloated a job's JSON to
// 20+ MB and every save hit Supabase's statement timeout.
const IMAGE_KEY = /^[0-9a-f]{64}\.(png|jpg|jpeg|gif|webp|bmp|svg|pdf)$/;
const MAX_BYTES = 25 * 1024 * 1024;
const CONTENT_TYPES = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", bmp: "image/bmp", svg: "image/svg+xml", pdf: "application/pdf",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/images/")) {
      const key = url.pathname.slice("/api/images/".length);
      if (!IMAGE_KEY.test(key)) return new Response("Not found", { status: 404 });
      if (request.method !== "PUT") {
        return new Response("Method not allowed", { status: 405, headers: { Allow: "PUT" } });
      }
      return putImage(request, env, key);
    }

    if (url.pathname === "/api/projects") {
      if (request.method !== "GET") {
        return new Response("Method not allowed", { status: 405, headers: { Allow: "GET" } });
      }
      return getProjects(request, env);
    }

    if (url.pathname.startsWith("/images/")) {
      const key = url.pathname.slice("/images/".length);
      if (!IMAGE_KEY.test(key)) return new Response("Not found", { status: 404 });
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
      }
      return getImage(request, env, key);
    }

    return env.ASSETS.fetch(request);
  },
};

async function putImage(request, env, key) {
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength === 0) return new Response("Missing body", { status: 400 });
  if (bytes.byteLength > MAX_BYTES) return new Response("Image too large", { status: 413 });

  // Refuse anything whose bytes don't match the name, so nobody can park
  // arbitrary content under a key that looks like someone else's image.
  const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  if (digest !== key.split(".")[0]) return new Response("Checksum mismatch", { status: 400 });

  const ext = key.split(".")[1];
  await env.IMAGES.put(key, bytes, { httpMetadata: { contentType: CONTENT_TYPES[ext] } });
  return Response.json({ url: "/images/" + key }, { status: 201 });
}

async function getImage(request, env, key) {
  const object = await env.IMAGES.get(key, { onlyIf: request.headers });
  if (!object) return new Response("Not found", { status: 404 });

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("ETag", object.httpEtag);
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  // Same origin as the app: stop an uploaded SVG from running script. Chrome
  // refuses to open a sandboxed PDF, so PDFs only get the no-sniff header.
  if (!key.endsWith(".pdf")) {
    headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  }
  headers.set("X-Content-Type-Options", "nosniff");

  if (!("body" in object)) return new Response(null, { status: 304, headers });
  headers.set("Content-Length", String(object.size));
  return new Response(request.method === "HEAD" ? null : object.body, { headers });
}

// ── Smartsheet job list ─────────────────────────────
// The "Project Admin" sheet (Company > Admin) is where every Austruss job
// number is issued, so it is the source for the handover's job details.
// Smartsheet sends no CORS headers and the token must stay server-side,
// hence this hop. Only these columns are ever read.
const PROJECT_ADMIN_SHEET = "2922076222476164";
const COLUMNS = {
  number:   "559574310408068",  // Project Number
  stage:    "972957946957700",  // Stage
  name:     "1205141408534404", // Austruss Project Name
  title:    "7805527736143748", // Project Title
  client:   "2176028201930628", // Client
  sector:   "6723142614470532", // Sector
  region:   "4406843758563204", // Region
  street:   "7437657224204164", // Street No. and Name
  suburb:   "6341525487177604", // Suburb
  state:    "3635459390394244", // State
  postcode: "4396122446450564", // Post Code
};
// Quotes and lost bids never get a handover; completed jobs stay so old
// handovers can still be linked.
const HANDOVER_STAGES = new Set(["In Progress", "To Be Converted", "Complete"]);
// Overhead codes (training, meetings, stock, R&D) and prospective projects.
const NON_JOB_REGIONS = new Set(["AUSTRUSS", "(prospective projects)"]);
// What the sheet's own lookups leave behind when they can't resolve.
const UNRESOLVED = new Set(["*CLIENT NOT LISTED*", "PROJECT NOT FOUND", "#NO MATCH"]);
const PROJECTS_TTL = 300; // seconds; the list changes a few times a day

async function getProjects(request, env) {
  if (!env.SMARTSHEET_TOKEN) {
    return Response.json({ error: "Smartsheet isn't connected yet (SMARTSHEET_TOKEN not set)" }, { status: 503 });
  }

  const cacheKey = new Request("https://austruss-handover.internal/projects-v1");
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const res = await fetch(
    `https://api.smartsheet.com/2.0/sheets/${PROJECT_ADMIN_SHEET}?columnIds=${Object.values(COLUMNS).join(",")}`,
    { headers: { Authorization: "Bearer " + env.SMARTSHEET_TOKEN } },
  );
  if (!res.ok) {
    return Response.json({ error: `Smartsheet said ${res.status}` }, { status: 502 });
  }
  const sheet = await res.json();

  const byId = Object.fromEntries(Object.entries(COLUMNS).map(([k, id]) => [id, k]));
  const seen = new Set();
  const projects = [];
  for (const row of sheet.rows || []) {
    const p = {};
    for (const cell of row.cells || []) {
      const key = byId[String(cell.columnId)];
      if (!key) continue;
      let v = cell.displayValue ?? cell.value;
      v = v == null ? "" : String(v).trim();
      if (UNRESOLVED.has(v)) v = "";
      p[key] = v;
    }
    // "25177.0" -> "25177": numbers come back with a decimal tail.
    p.number = (p.number || "").replace(/\.0+$/, "");
    p.postcode = (p.postcode || "").replace(/\.0+$/, "");
    if (!p.number || !HANDOVER_STAGES.has(p.stage) || NON_JOB_REGIONS.has(p.region)) continue;
    if (p.sector === "(Internal)" || seen.has(p.number)) continue;
    seen.add(p.number);
    projects.push(p);
  }

  const out = Response.json({ fetchedAt: new Date().toISOString(), projects }, {
    headers: { "Cache-Control": `max-age=${PROJECTS_TTL}` },
  });
  await cache.put(cacheKey, out.clone());
  return out;
}
