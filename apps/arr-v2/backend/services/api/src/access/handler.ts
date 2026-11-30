/**
 * Same-origin Access Request Review HTTP API and static asset handler.
 * This is a functional demo, not security accreditation. Comments are explanatory;
 * County SSO, sponsor-directory, Smartsheet and physical-access APIs remain out of scope.
 * The owner-authorized workspace adds personal accounts and an optional email outbox.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import {
  AccessError,
  newRequest,
  sha256,
  transition,
  validateIntake,
  validateFirstPage,
  type Role,
} from "./domain.js";
import { AccessStore, limitStaffLogin, productionStore } from "./store.js";
import credentials from "./credentials.json";
import { WorkspaceStore } from "./workspace/store.js";
import { WorkspaceService } from "./workspace/service.js";
import {
  MODELS_ORIGIN,
  MODELS_STATE_COOKIE,
  authenticateModelsCredentials,
  authorizeModels,
  createStaffSessionFromModels,
  exchangeModelsCode,
  modelsSharedSecret,
  newModelsState,
  parseModelsIdentity,
  revalidateModelsIdentity,
  verifyModelsBearer,
} from "./workspace/models-sso.js";
import { deliverMail } from "./workspace/mail.js";

const derive = promisify(scrypt);
const MAX_BYTES = 900_000;
const COOKIE = "tschutes_arr_session";
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const assets = new Map<string, { type: string; body: Buffer }>();
const publicDir = existsSync(
  join(process.cwd(), "dist/access-public/index.html"),
)
  ? join(process.cwd(), "dist/access-public")
  : join(process.cwd(), "services/api/src/access/public");
for (const [file, type] of [
  ["index.html", "text/html; charset=utf-8"],
  ["app.js", "application/javascript; charset=utf-8"],
  ["style.css", "text/css; charset=utf-8"],
  ["workspace.html", "text/html; charset=utf-8"],
  ["legacy-workspace-redirect.js", "application/javascript; charset=utf-8"],
  ["production.html", "text/html; charset=utf-8"],
  ["production.js", "application/javascript; charset=utf-8"],
  ["intro-video.js", "application/javascript; charset=utf-8"],
  ["station-qr.js", "application/javascript; charset=utf-8"],
  ["vendor/jsQR.js", "application/javascript; charset=utf-8"],
  ["production.css", "text/css; charset=utf-8"],
  ["arr-concept-overview-final-marin-2026-10-14.mp4", "video/mp4"],
  ["air-transfer-mattress-refurbishment-simulation-presentation-marin-2026-10-31.mp4", "video/mp4"],
  ["air-transfer-mattress-refurbishment-simulation-presentation-elevenlabs-roger-2026-10-31.mp4", "video/mp4"],
  ["tickets.js", "application/javascript; charset=utf-8"],
  ["workspace.js", "application/javascript; charset=utf-8"],
  ["workspace.css", "text/css; charset=utf-8"],
]) {
  assets.set(file, { type, body: readFileSync(join(publicDir, file)) });
}
function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}
function singleByteRange(
  header: string,
  length: number,
): { start: number; end: number } | "unsatisfiable" | null {
  const separator = header.indexOf("=");
  if (separator < 0 || header.slice(0, separator).trim().toLowerCase() !== "bytes")
    return null;
  const value = header.slice(separator + 1).trim();
  if (value.includes(",")) return null;
  const match = /^(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const representationLength = BigInt(length);
  if (!match[1]) {
    const suffixLength = BigInt(match[2]);
    if (suffixLength <= 0n) return "unsatisfiable";
    return {
      start: Number(suffixLength >= representationLength ? 0n : representationLength - suffixLength),
      end: length - 1,
    };
  }
  const start = BigInt(match[1]);
  const requestedEnd = match[2] ? BigInt(match[2]) : representationLength - 1n;
  if (start >= representationLength || requestedEnd < start)
    return "unsatisfiable";
  return {
    start: Number(start),
    end: Number(requestedEnd >= representationLength ? representationLength - 1n : requestedEnd),
  };
}
// Bound the entire JSON body before parsing. This cap limits one request, not
// aggregate CPU/memory/socket consumption; edge timeout/concurrency limits remain needed.
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!String(req.headers["content-type"] ?? "").startsWith("application/json"))
    throw new AccessError(415, "JSON content is required.");
  if (Number(req.headers["content-length"]) > MAX_BYTES)
    throw new AccessError(413, "Photo/request is too large.");
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > MAX_BYTES)
      throw new AccessError(413, "Photo/request is too large.");
    chunks.push(Buffer.from(chunk));
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error();
    return value;
  } catch {
    throw new AccessError(400, "Invalid request data.");
  }
}
// Treat image bytes as hostile: decode with a pixel ceiling, resize and re-encode
// to JPEG so EXIF/GPS is dropped. This is NOT malware scanning or proof of identity.
// PROPOSED: approved quarantine/scanner and isolated decoding for real-data uploads.
async function cleanPhoto(input: unknown): Promise<string | null> {
  if (!input) return null;
  if (
    typeof input !== "string" ||
    input.length > 800_000 ||
    !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(input)
  )
    throw new AccessError(
      400,
      "Use a JPG, PNG, or WebP photo under 600 KB after resizing.",
    );
  try {
    const bytes = Buffer.from(input.split(",")[1], "base64");
    // Decode, bound pixel count, re-encode and strip EXIF/GPS on the server as well as client.
    const output = await sharp(bytes, {
      limitInputPixels: 20_000_000,
      animated: false,
    })
      .rotate()
      .resize(1000, 1000, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 75 })
      .toBuffer();
    return "data:image/jpeg;base64," + output.toString("base64");
  } catch {
    throw new AccessError(
      400,
      "That photo could not be read. Please select a different image.",
    );
  }
}
function token(req: IncomingMessage) {
  return cookieValue(req, COOKIE);
}
function cookieValue(req: IncomingMessage, name: string) {
  return (
    req.headers.cookie
      ?.split(";")
      .map((v) => v.trim())
      .find((v) => v.startsWith(name + "="))
      ?.slice(name.length + 1) ?? ""
  );
}
function redirect(res: ServerResponse, location: string) {
  res.writeHead(302, { Location: location });
  res.end();
}
function trustedEdgeIp(req: IncomingMessage) {
  // DEMO ASSUMPTION: forwarding headers come from a trusted edge. Direct callers
  // must not be able to spoof these headers to rotate a rate-limit identity.
  return String(
    req.headers["cf-connecting-ip"] ??
      req.headers["x-forwarded-for"] ??
      req.socket.remoteAddress,
  ).split(",")[0].trim();
}
function modelsRouteName(suffix: string) {
  return suffix.startsWith("sso/models/") ? suffix.slice("sso/models/".length) : "";
}
async function limitModelsPublicRoute(store: AccessStore, suffix: string, method: string | undefined, ip: string) {
  const publicRoute = method === "GET" && /^(start|callback|authorize)$/.exec(
    modelsRouteName(suffix),
  )?.[1];
  if (!publicRoute) return;
  const maximum = publicRoute === "start" ? 60 : 120;
  await store.limit(`sso:models:public:${publicRoute}:ip:${sha256(ip)}`, maximum, 900);
  await store.limit(`sso:models:public:${publicRoute}:global`, 10_000, 3600);
}
async function limitModelsBackchannel(store: AccessStore, route: string) {
  await store.limit(`sso:models:backchannel:${route}:service`, 20_000, 900);
  await store.limit("sso:models:backchannel:global", 100_000, 3600);
}
function safeRecord(record: Record<string, unknown>) {
  const { receiptHash: _receipt, photo, ...rest } = record;
  return { ...rest, hasPhoto: Boolean(photo) };
}
// HTTP trust boundary: public intake/receipt routes precede the staff-session gate.
// The local flag permits non-Secure cookies for loopback testing only; never expose
// that configuration as a County internet-facing service.
export function createAccessHandler(
  store: AccessStore | undefined,
  local = false,
  auth = credentials,
  workspaceEnabled = true,
) {
  let lastCleanup = 0;
  const workspaceStore = store ? new WorkspaceStore(store.pool) : undefined;
  const workspace = workspaceStore
    ? new WorkspaceService(workspaceStore)
    : undefined;
  let sendingMail = false;
  if (
    workspaceStore &&
    process.env.TSCHUTES_MAIL_API_KEY &&
    process.env.TSCHUTES_MAIL_FROM
  ) {
    const timer = setInterval(() => {
      if (sendingMail) return;
      sendingMail = true;
      void deliverMail(workspaceStore)
        .catch(() => {})
        .finally(() => {
          sendingMail = false;
        });
    }, 10000);
    timer.unref();
  }
  return async function handle(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ): Promise<boolean> {
    if (path !== "/access-demo" && !path.startsWith("/access-demo/"))
      return false;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Permissions-Policy",
      "camera=(self), microphone=(), geolocation=()",
    );
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    const suffix = path.slice("/access-demo".length).replace(/^\//, "");
    const method = req.method;
    try {
      if ((method === "GET" || method === "HEAD") && (!suffix || assets.has(suffix))) {
        if (!suffix && !req.url?.split("?")[0].endsWith("/")) {
          res.writeHead(308, { Location: (req.url ?? "").split("?")[0] + "/" });
          res.end();
          return true;
        }
        const asset = assets.get(
          suffix || (workspaceEnabled ? "workspace.html" : "index.html"),
        )!;
        const headers: Record<string, string | number> = {
          "Content-Type": asset.type,
          "Content-Length": asset.body.length,
        };
        if (asset.type === "video/mp4") headers["Accept-Ranges"] = "bytes";
        if (method === "GET" && asset.type === "video/mp4" && req.headers.range) {
          const range = singleByteRange(req.headers.range, asset.body.length);
          if (range === "unsatisfiable") {
            res.writeHead(416, {
              ...headers,
              "Content-Length": 0,
              "Content-Range": `bytes */${asset.body.length}`,
            });
            res.end();
            return true;
          }
          if (range) {
            const slice = asset.body.subarray(range.start, range.end + 1);
            res.writeHead(206, {
              ...headers,
              "Content-Length": slice.length,
              "Content-Range": `bytes ${range.start}-${range.end}/${asset.body.length}`,
            });
            res.end(slice);
            return true;
          }
        }
        res.writeHead(200, headers);
        res.end(method === "HEAD" ? undefined : asset.body);
        return true;
      }
      if (!store)
        throw new AccessError(
          503,
          "Durable storage is not configured. No request was saved.",
        );
      await store.init();
      if (Date.now() - lastCleanup > 3600000) {
        await store.cleanup();
        lastCleanup = Date.now();
      }
      const requestUrl = new URL(req.url ?? path, "http://arr.local");
      const ip = trustedEdgeIp(req);
      await limitModelsPublicRoute(store, suffix, method, ip);
      const modelsBackchannel = method === "POST" && /^(exchange|credentials|revalidate)$/.exec(
        modelsRouteName(suffix),
      )?.[1];
      if (modelsBackchannel) {
        verifyModelsBearer(
          typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
        );
        await limitModelsBackchannel(store, modelsBackchannel);
      }
      if (workspaceStore && suffix === "sso/models/start" && method === "GET") {
        const state = newModelsState();
        const destination = new URL("/sso/arr/authorize", MODELS_ORIGIN);
        destination.searchParams.set("state", state);
        res.setHeader(
          "Set-Cookie",
          `${MODELS_STATE_COOKIE}=${state}; HttpOnly; SameSite=Lax; Path=/api/access-demo; Max-Age=60${local ? "" : "; Secure"}`,
        );
        redirect(res, destination.toString());
        return true;
      }
      if (workspaceStore && suffix === "sso/models/authorize" && method === "GET") {
        const result = await authorizeModels(
          workspaceStore,
          cookieValue(req, "tschutes_workspace"),
          requestUrl.searchParams.get("state"),
        );
        const destination = new URL("/sso/arr/callback", MODELS_ORIGIN);
        destination.searchParams.set("code", result.code);
        destination.searchParams.set("state", result.state);
        redirect(res, destination.toString());
        return true;
      }
      if (workspaceStore && suffix === "sso/models/credentials" && method === "POST") {
        json(res, 200, await authenticateModelsCredentials(workspaceStore, await body(req)));
        return true;
      }
      if (workspaceStore && suffix === "sso/models/revalidate" && method === "POST") {
        json(res, 200, await revalidateModelsIdentity(workspaceStore, await body(req)));
        return true;
      }
      if (workspaceStore && suffix === "sso/models/exchange" && method === "POST") {
        json(res, 200, await exchangeModelsCode(workspaceStore, await body(req)));
        return true;
      }
      if (workspaceStore && suffix === "sso/models/callback" && method === "GET") {
        const state = requestUrl.searchParams.get("state") ?? "";
        const code = requestUrl.searchParams.get("code") ?? "";
        if (!state || !code || cookieValue(req, MODELS_STATE_COOKIE) !== state)
          throw new AccessError(401, "Shared sign-in state is invalid or expired.");
        const modelsResponse = await fetch(`${MODELS_ORIGIN}/sso/arr/exchange`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${modelsSharedSecret()}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ code, state }),
          signal: AbortSignal.timeout(5000),
        });
        if (!modelsResponse.ok)
          throw new AccessError(
            modelsResponse.status === 403 ? 403 : 401,
            "Models shared sign-in was rejected.",
          );
        const identity = parseModelsIdentity(await modelsResponse.json());
        const session = await createStaffSessionFromModels(workspaceStore, identity);
        const secure = local ? "" : "; Secure";
        res.setHeader("Set-Cookie", [
          `tschutes_workspace=${session}; HttpOnly; SameSite=Lax; Path=/api/access-demo; Max-Age=14400${secure}`,
          `${MODELS_STATE_COOKIE}=; HttpOnly; SameSite=Lax; Path=/api/access-demo; Max-Age=0${secure}`,
        ]);
        redirect(res, "/api/access-demo/production.html");
        return true;
      }
      if (["POST", "PATCH", "DELETE"].includes(method ?? "")) {
        // JSON plus a required custom header prevents cross-origin simple-form submission.
        if (req.headers["x-arr-request"] !== "1")
          throw new AccessError(403, "Open the form and try again.");
        const origin = req.headers.origin;
        const host = String(req.headers["x-forwarded-host"] ?? req.headers.host)
          .split(",")[0]
          .trim();
        if (origin && new URL(origin).host !== host)
          throw new AccessError(403, "Cross-origin requests are not allowed.");
        if (req.headers["sec-fetch-site"] === "cross-site")
          throw new AccessError(403, "Cross-origin requests are not allowed.");
      }
      // New workspace is additive; legacy records and endpoints remain isolated.
      if (suffix.startsWith("v2/") && workspace && workspaceStore) {
        if (method !== "POST") throw new AccessError(405, "Use POST.");
        const route = suffix.slice(3);
        if (route === 'production-login' || route === 'production-workspace-login') {
          // Resource-abuse ceiling, NOT the credential-guessing allowance. A shared
          // facility NAT may send hundreds of valid logins at shift change.
          await store.limit('v2:production-login:traffic:ip:' + sha256(ip), 1200, 900);
          await store.limit('v2:production-login:traffic:global', 20000, 3600);
        } else if (route === 'login') {
          await limitStaffLogin(store, sha256(ip));
        } else if (['catalog','production-catalog','logout','production-logout'].includes(route)) {
          // Shared-IP sign-in bootstrap must not recreate the removed login bottleneck.
          await store.limit('v2:bootstrap:' + route + ':' + sha256(ip), 1200, 900);
          await store.limit('v2:bootstrap:global', 30000, 3600);
        } else {
          await store.limit(
            "v2:" + route + ":" + sha256(ip),
            ["activate", "activation-info", "reset-request"].includes(route) ? 12 : route === "session-state" ? 1200 : 120,
            900,
          );
          await store.limit(route === "session-state" ? "v2:session-state:global" : "v2:global", route === "session-state" ? 120000 : 3000, 3600);
          if (
            ["activate", "activation-info", "reset-request", "submit", "draft"].includes(
              route,
            )
          )
            await store.limit(
              "v2:bounded:" + route,
              route === "draft" ? 400 : 200,
              3600,
            );
        }
        const input = await body(req);
        if (input.website)
          throw new AccessError(400, "Unable to process request.");
        const session = cookieValue(req, 'tschutes_workspace');
        const photo =
          ["submit", "production-submit", "ticket-attach"].includes(route) ? await cleanPhoto(input.photo) : undefined;
        const operatorSession = cookieValue(req, 'production_operator');
        const result = await workspace.execute(route, input, session, photo, operatorSession, sha256(ip));
        const secure = local ? '' : '; Secure';
        const operatorCookie = (value: string) => `production_operator=${value}; HttpOnly; SameSite=Strict; Path=/api/access-demo; Max-Age=${value ? 14400 : 0}${secure}`;
        const staffCookie = (value: string) => `tschutes_workspace=${value}; HttpOnly; SameSite=Lax; Path=/api/access-demo; Max-Age=${value ? 14400 : 0}${secure}`;
        if (route === 'production-workspace-login') {
          const { realm, token } = result;
          if (realm === 'staff') res.setHeader('Set-Cookie', [operatorCookie(''), staffCookie(token)]);
          else if (realm === 'associate') res.setHeader('Set-Cookie', operatorCookie(token));
          else throw new Error('Unexpected workspace login outcome');
          delete result.realm;
          delete result.token;
        } else if (route === 'production-login' || route === 'production-logout') {
          res.setHeader('Set-Cookie', operatorCookie(route === 'production-login' ? result.token : ''));
          delete result.token;
        } else if (['login', 'logout', 'password', 'activate'].includes(route)) {
          res.setHeader('Set-Cookie', staffCookie(route === 'login' ? result.token : ''));
          delete result.token;
        }
        if (!sendingMail) {
          sendingMail = true;
          void deliverMail(workspaceStore)
            .catch(() => {})
            .finally(() => {
              sendingMail = false;
            });
        }
        json(res, 200, result);
        return true;
      }
      if (suffix === "health" && method === "GET") {
        json(res, 200, {
          status: "ok",
          storage: "postgres",
          demo: true,
          retentionDays: null,
        });
        return true;
      }
      // First-page capture returns only timing metadata, never a confirmation number.
      // Only validateFirstPage fields are retained; the client token is hashed.
      if (suffix === "drafts" && method === "POST") {
        await store.limit("draft:" + sha256(ip), 60, 3600);
        await store.limit("draft:global", 400, 3600);
        const input = await body(req);
        if (
          input.website ||
          typeof input.draftToken !== "string" ||
          !/^[A-Za-z0-9_-]{43}$/.test(input.draftToken)
        )
          throw new AccessError(400, "Open the form and complete page one.");
        // Preserve already-open legacy attempts, but prevent fresh intake on an
        // archived version once the versioned workspace is the public entry.
        if (workspaceEnabled) {
          const existing = await store.pool.query(
            "SELECT 1 FROM tschutes_arr_drafts WHERE token_hash=$1",
            [sha256(input.draftToken)],
          );
          if (!existing.rows.length)
            throw new AccessError(
              409,
              "This is the archived ARR 0.1 form. Open the main demo for the latest version.",
            );
        }
        const saved = await store.saveDraft(
          sha256(input.draftToken),
          randomUUID(),
          validateFirstPage(input.data),
        );
        json(res, 200, saved);
        return true;
      }
      // Final submit validates again, cleans the image and atomically consumes the
      // draft window. Validation/acknowledgment is not sponsor or identity verification.
      if (suffix === "requests" && method === "POST") {
        await store.limit("submit:" + sha256(ip), 30, 3600);
        // A global hourly ceiling bounds public demo storage even with rotating source IPs.
        await store.limit("submit:global", 200, 3600);
        const input = await body(req);
        if (input.website)
          throw new AccessError(400, "Unable to submit this request.");
        if (
          typeof input.draftToken !== "string" ||
          !/^[A-Za-z0-9_-]{43}$/.test(input.draftToken)
        )
          throw new AccessError(
            428,
            "Return to page one and click Continue before submitting.",
          );
        const data = validateIntake(input.data);
        const photo = await cleanPhoto(input.photo);
        const { record, receipt } = newRequest(data, photo);
        const result = await store.completeDraft(
          sha256(input.draftToken),
          record,
          receipt,
        );
        json(res, 201, result);
        return true;
      }
      // Receipt lookup is deliberately public but requires a 256-bit capability.
      // Keep URLs/fragments, receipt bodies and responses out of logs/analytics.
      if (suffix === "status" && method === "POST") {
        await store.limit("status:" + sha256(ip), 100, 600);
        const input = await body(req);
        if (typeof input.receipt !== "string" || input.receipt.length !== 43)
          throw new AccessError(404, "Receipt not found or expired.");
        const found = await store.byReceipt(sha256(input.receipt));
        if (!found) throw new AccessError(404, "Receipt not found or expired.");
        json(res, 200, found);
        return true;
      }
      // DEMO ONLY: selecting a role does not grant it without that role password,
      // but anyone knowing both passwords can act in both roles. No individual SSO.
      // PROPOSED: County IdP + MFA, admin-assigned entitlements and separation of duties.
      if (suffix === "login" && method === "POST") {
        await store.limit("login:" + sha256(ip), 12, 900);
        await store.limit("login:global", 100, 900);
        const input = await body(req);
        const role = input.role === "manager" ? "manager" : "reviewer";
        const stored = auth[role];
        const password =
          typeof input.password === "string" ? input.password : "";
        if (password.length > 200)
          throw new AccessError(400, "Invalid password.");
        const calculated = (await derive(password, stored.salt, 64)) as Buffer;
        if (!timingSafeEqual(calculated, Buffer.from(stored.hash, "hex")))
          throw new AccessError(401, "Role or password is incorrect.");
        const sessionToken = randomBytes(32).toString("base64url");
        await store.login(sha256(sessionToken), role);
        res.setHeader(
          "Set-Cookie",
          `${COOKIE}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/api/access-demo; Max-Age=14400${local ? "" : "; Secure"}`,
        );
        json(res, 200, { role });
        return true;
      }
      // All following request-list, attachment and decision routes require a session.
      // Access is role-wide, not facility/department/record-scoped.
      const role: Role | undefined = await store.session(sha256(token(req)));
      if (suffix === "session" && method === "GET") {
        json(res, 200, { role: role ?? null });
        return true;
      }
      if (!role)
        throw new AccessError(401, "Please sign in to the staff workspace.");
      if (suffix === "logout" && method === "POST") {
        await store.logout(sha256(token(req)));
        res.setHeader(
          "Set-Cookie",
          `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/api/access-demo; Max-Age=0${local ? "" : "; Secure"}`,
        );
        json(res, 200, { ok: true });
        return true;
      }
      if (suffix === "requests" && method === "GET") {
        json(res, 200, await store.list());
        return true;
      }
      const match = /^requests\/([^/]+)(\/photo)?$/.exec(suffix);
      if (match && uuid.test(match[1])) {
        const id = match[1];
        if (method === "GET" && match[2]) {
          const record = await store.get(id);
          if (!record?.photo) throw new AccessError(404, "Photo not found.");
          res.writeHead(200, { "Content-Type": "image/jpeg" });
          res.end(Buffer.from(record.photo.split(",")[1], "base64"));
          return true;
        }
        if (method === "PATCH" && !match[2]) {
          const input = await body(req);
          const record = await store.update(id, (r) =>
            transition(r, role, input),
          );
          json(
            res,
            200,
            safeRecord(record as unknown as Record<string, unknown>),
          );
          return true;
        }
      }
      throw new AccessError(404, "Page or operation not found.");
    } catch (e) {
      if (e instanceof AccessError) json(res, e.status, { error: e.message });
      else {
        // Access errors intentionally log only the exception class, not request data.
        // Reverse-proxy, shared ARR routes and platform logging need separate review.
        console.error(
          "[T-schutes ARR] operation failed",
          e instanceof Error ? e.name : "Error",
        );
        json(res, 503, {
          error:
            "Service temporarily unavailable. Please try again; do not assume your request was saved.",
        });
      }
      return true;
    }
  };
}
let handler: ReturnType<typeof createAccessHandler> | undefined;
export async function handleAccessRequest(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
) {
  // Instantiate only for this sub-application; startup failure must not interrupt ARR-V2.
  if (path !== "/access-demo" && !path.startsWith("/access-demo/"))
    return false;
  handler ??= createAccessHandler(
    productionStore(),
    process.env.TSCHUTES_LOCAL === "true",
  );
  return handler(req, res, path);
}
