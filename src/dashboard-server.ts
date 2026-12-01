/**
 * pi-compagnon — local web dashboard server (phase 3-c, SECURITY brick).
 *
 * In-process HTTP server inside the pi extension (pattern pi-teach, ported
 * from learn-with-claude `mcp/dashboard.js`, MIT — see THIRD-PARTY-NOTICES.md),
 * bound to 127.0.0.1 ONLY, serving ONE static page (`dashboard/dashboard.html`)
 * plus a small JSON API over the global deck (`./deck.ts`).
 *
 * Contract: tasks/p3c-server.md, doc/06-DASHBOARD-ET-SM2.md (serveur + onglets +
 * invariants), doc/08-PORTABILITE.md rules 6-7 (dashboard = universal loopback
 * surface, zero dependency, never required by herdr/hc), doc/09-ARCHITECTURE.md
 * (server.ts + dashboard/, `session_shutdown` close), README §Dashboard.
 *
 * Anti-leak invariants (doc/06, audited below):
 *  1. bind loopback only — `server.listen(port, "127.0.0.1")`, never 0.0.0.0;
 *  2. port = config.dashboard.port (default 4747) + scan of 10 ports when busy,
 *     `server.unref()`, idempotent close on explicit stop() (session_shutdown);
 *  3. grading is server-side ONLY: POST /api/answer calls deck.answerQuiz with
 *     source "dashboard"; the client never computes correct/incorrect;
 *  4. the correct answer NEVER leaves the server before the learner answered:
 *     /api/state exposes the quiz pool WITHOUT `answerIndex`, and a `reveal`
 *     field (answer + explanation) appears only once a correct attempt exists
 *     (lwc port: a missed question stays a real retry). Flashcard backs are
 *     stripped from /api/state too and served only by the dedicated
 *     POST /api/reveal after the explicit "show answer" action;
 *  5. Origin check on every POST: an Origin whose host != Host → 403;
 *  6. unanswered questions stay open (client-side retry/filter);
 *  7. the session never waits on the dashboard: start() is fully async,
 *     never throws, and the server is unref'd — it cannot keep pi alive;
 *  8. zero dependency, zero build: node:http + node built-ins + relative
 *     imports only; the page is a single HTML file (system fonts, no .woff2,
 *     no CDN, no eval).
 *
 * Routes (no route ever maps a URL path to the filesystem → traversal is a
 * fixed 404 by construction):
 *   GET  /             → the page (text/html, no-store)
 *   GET  /api/health   → { app, build, lastSeen }            (BUILD fingerprint)
 *   GET  /api/stamp    → { stamp }  (deck mtime; cheap poll, refreshes lastSeen)
 *   GET  /api/state    → full state WITHOUT answers (see above), refreshes lastSeen
 *   POST /api/grade    { card_id, grade }        → deck.gradeCard
 *   POST /api/answer   { quiz_id, chosen_index } → deck.answerQuiz(source dashboard);
 *                        the response carries correct + correct answer + explanation
 *                        (only at that moment). 404 unknown route · 403 cross-site
 *                        Origin · 400 invalid JSON / invalid input · body > 1 Mo →
 *                        socket destroyed, no response.
 *   POST /api/reveal   { card_id }               → { card_id, back } (flashcard verso,
 *                        explicit action only; 404 unknown card)
 *
 * Auto-audit — 10 vectors (replayed by the independent audit; how each is
 * checked against a live handle, deck seeded in a temp dir):
 *  | # | Vector                                        | Expected |
 *  | 1 | GET /api/state                                | no `answerIndex` in quizzes, `reveal: null` until a correct attempt, `due[].back === null`, live quizzes carry no `correctIndex` before answering |
 *  | 2 | POST /api/answer, `Origin: http://evil.example` | 403, deck untouched (0 attempt) |
 *  | 3 | POST /api/answer wrong then correct           | wrong → 200 correct:false, reveal stays null (real retry); correct → 200 with correct/correct_answer/explanation, then /api/state shows `reveal` |
 *  | 4 | base port occupied (foreign/older server)     | scan +10 → URL on the next free port; same-BUILD server on a scanned port → its URL reused, no second listener |
 *  | 5 | double start()                                | same URL both times, one server |
 *  | 6 | stop() twice                                  | idempotent, no throw; url() → null; port closed (ECONNREFUSED) |
 *  | 7 | POST body 2 Mo                                | socket destroyed, no HTTP response, server still answers /api/health afterwards |
 *  | 8 | GET /../../etc/passwd (+ %-encoded variants)  | 404, body never touches the disk |
 *  | 9 | bind address                                  | reachable on 127.0.0.1, NOT reachable on a non-loopback interface address |
 *  |10 | non-blocking poll                             | 50 concurrent /api/stamp + one /api/state complete < 1 s; start() returns without ever blocking the session |
 *  (+ invalid JSON → 400, unknown route → 404, POST /api/reveal unknown card → 404.)
 *
 * Deliberate decisions:
 *  - `url` is delivered as the `url()` accessor (index.ts calls
 *    `dashboard.url()`); a data property and a method cannot share the name,
 *    so the task sketch's `DashboardHandle { url: string | null }` field becomes
 *    the method of the same name.
 *  - `getPage()` is called once and cached; if it throws or returns empty
 *    (index.ts wiring not finished), the page is read from
 *    `../dashboard/dashboard.html` next to this module, so the server works
 *    either way. BUILD = sha1(page + server/deck/config sources).slice(0,12),
 *    like lwc: a session running newer code never reuses an older dashboard.
 *  - lwc's agent header / mode / fonts routes are NOT ported: no agents here
 *    (deck.ts decision D22), `mode` belongs to config.ts and is merged into
 *    `progress` by this server, and the page uses system fonts (zero files).
 *  - Every request/response path is inside try/catch: a server error can
 *    never crash pi, and start() never throws (null on failure).
 *  - TypeScript erasable only (doc/09): interfaces + `as` casts, no enums.
 *
 * Run the audit: node --test /tmp/p3c-audit.test.ts (ad hoc, not committed —
 * this task may only touch extensions/server.ts and dashboard/dashboard.html).
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "./config.ts";
import {
	answerQuiz,
	deckFilePath,
	dueCards,
	gradeCard,
	liveLessons,
	loadDeck,
	progress,
	type Card,
	type DeckData,
	type Grade,
} from "./deck.ts";

/** App id reported by /api/health (lwc's MAGIC). */
export const APP_ID = "pi-compagnon";
/** Loopback only — invariant 1. */
const HOST = "127.0.0.1";
/** How many ports are scanned when the configured one is busy (invariant 2). */
const PORT_SCAN = 10;
/** POST body cap: bigger → socket destroyed (invariant, lwc's 1e6). */
const MAX_BODY_BYTES = 1_000_000;
/** Timeout of the health probe used while scanning ports. */
const HEALTH_TIMEOUT_MS = 250;

export interface DashboardOptions {
	/** `~/.compagnon/opencode` (config). */
	getDeckDir(): string;
	/** config.dashboard.port. */
	getPort(): number;
	/** dashboard/dashboard.html, read once by the caller. */
	getPage(): string;
}

export interface DashboardHandle {
	/** Starts if not already running; URL, or null on failure — NEVER throws. */
	start(): Promise<string | null>;
	/** Current URL, or null when stopped. */
	url(): string | null;
	/** Idempotent close (called on session_shutdown). */
	stop(): void;
	/** True when this handle owns the listener (false when it reused another session's). */
	owned?(): boolean;
}

/** One quiz of the /api/state pool — WITHOUT answerIndex (invariant 4). */
interface QuizPoolItem {
	id: string;
	question: string;
	options: string[];
	tags: string[];
	kind: string;
	lessonId: string;
	lesson: string;
	attempts: number;
	lastAt: number | null;
	firstCorrect: boolean | null;
	lastCorrect: boolean | null;
	/** Answer + explanation, present ONLY after a correct attempt exists. */
	reveal: { answer: string; explanation: string } | null;
}

/** A due card as /api/state exposes it — the back is stripped (invariant 4). */
type DueCardView = Omit<Card, "back"> & { back: null; lesson: string };

interface Running {
	server: http.Server;
	url: string;
	port: number;
}

interface HealthInfo {
	app: string;
	build: string;
	lastSeen: number;
}

interface BodyResult {
	ok: boolean;
	tooLarge: boolean;
	value?: unknown;
}

/** Host allowlist: loopback name/address + the serving port (`:80` may be implicit). */
export function isAllowedHost(host: string | undefined, port: number): boolean {
	const value = String(host ?? "").toLowerCase();
	if (value === `${HOST}:${port}` || value === `localhost:${port}`) return true;
	if (port === 80) return value === HOST || value === "localhost";
	return false;
}

/** Pure BUILD fingerprint: page + the sources that shape the served API. */
export function computeBuildFingerprint(
	page: string,
	sources: ReadonlyArray<string | Uint8Array> = [],
): string {
	const hash = crypto.createHash("sha1");
	hash.update(page);
	for (const source of sources) hash.update(source);
	return hash.digest("hex").slice(0, 12);
}

/** GET /api/health on a port, like lwc's probe. null when nobody answers. */
function probeHealth(port: number): Promise<HealthInfo | null> {
	return new Promise((resolve) => {
		const req = http.get({ host: HOST, port, path: "/api/health", timeout: HEALTH_TIMEOUT_MS }, (res) => {
			let data = "";
			res.on("data", (chunk: Buffer) => {
				data += chunk;
			});
			res.on("end", () => {
				try {
					const parsed = JSON.parse(data) as Partial<HealthInfo>;
					resolve(parsed && typeof parsed.app === "string" ? (parsed as HealthInfo) : null);
				} catch {
					resolve(null);
				}
			});
		});
		req.on("timeout", () => req.destroy());
		req.on("error", () => resolve(null));
	});
}

/** listen() on 127.0.0.1 only; resolves false instead of throwing. */
function listenLoopback(server: http.Server, port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const onError = () => {
			server.off("listening", onListening);
			resolve(false);
		};
		const onListening = () => {
			server.off("error", onError);
			resolve(true);
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(port, HOST);
	});
}

/** Close a server best-effort (never throws, works even while binding). */
function closeServer(server: http.Server): void {
	try {
		server.close();
	} catch {
		/* already closed */
	}
	try {
		server.closeAllConnections();
	} catch {
		/* older node: close() alone is enough */
	}
}

/**
 * Create the dashboard handle. Starting is lazy and asynchronous (invariant 7):
 * nothing listens until start() is called, and the factory itself opens no
 * socket, no timer, no watcher (pi docs §Long-lived resources and shutdown).
 */
export function createDashboard(opts: DashboardOptions): DashboardHandle {
	let running: Running | null = null;
	// Set when start() reused another session's server (same BUILD): we do not
	// own it, stop() must not close it, but url() still reports it.
	let reusedUrl: string | null = null;
	/** Shared in-flight start (double start() → one listener, same URL). */
	let starting: Promise<string | null> | null = null;
	/** Bumped by stop(); an in-flight start notices and closes what it bound. */
	let generation = 0;
	let lastSeen = 0;
	let pageCache: string | null = null;
	let buildCache: string | null = null;
	/** The page, read once; getPage() first, module-relative file as fallback. */
	function readPage(): string {
		if (pageCache != null) return pageCache;
		let page = "";
		try {
			page = String(opts.getPage() ?? "");
		} catch {
			page = "";
		}
		if (page.length === 0) {
			try {
				const here = path.dirname(fileURLToPath(import.meta.url));
				page = fs.readFileSync(path.join(here, "..", "dashboard", "dashboard.html"), "utf8");
			} catch {
				page = "";
			}
		}
		pageCache = page;
		return page;
	}

	/** BUILD fingerprint: page + server/deck/config sources, like lwc. */
	function buildFingerprint(): string {
		if (buildCache != null) return buildCache;
		const sources: Array<string | Uint8Array> = [];
		for (const file of ["./dashboard-server.ts", "./deck.ts", "./config.ts"]) {
			try {
				sources.push(fs.readFileSync(fileURLToPath(new URL(file, import.meta.url))));
			} catch {
				sources.push(`missing:${file}`);
			}
		}
		const value = computeBuildFingerprint(readPage(), sources);
		buildCache = value;
		return value;
	}

	/** Deck mtime — changes whenever the deck (or the agent activity in it) does. */
	function stamp(): number {
		try {
			return fs.statSync(deckFilePath(opts.getDeckDir())).mtimeMs;
		} catch {
			return 0;
		}
	}

	function send(res: http.ServerResponse, status: number, body: unknown, type = "application/json"): void {
		const headers: Record<string, string> = { "Content-Type": type, "Cache-Control": "no-store" };
		if (type.startsWith("text/html")) {
			// Audit release M1: defense in depth — even if a value ever slipped
			// through escaping, nothing can be fetched from another origin.
			headers["Content-Security-Policy"] =
				"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";
			headers["X-Frame-Options"] = "DENY"; // clickjacking defense in depth
		}
		try {
			res.writeHead(status, headers);
			res.end(type === "application/json" ? JSON.stringify(body) : body);
		} catch {
			/* socket already gone */
		}
	}

	/** Read a POST body; > 1 Mo destroys the socket (no response at all). */
	function readBody(req: http.IncomingMessage): Promise<BodyResult> {
		return new Promise((resolve) => {
			// Audit externe F7 : décodage UNE SEULE fois, à la fin. `data += chunk`
			// décodait chaque chunk isolément — un caractère multi-octet coupé
			// par TCP (ex. « é » = C3 A9 entre deux chunks) devenait U+FFFD et
			// JSON.parse échouait (400 « invalid JSON »).
			const chunks: Buffer[] = [];
			let size = 0;
			let tooLarge = false;
			req.on("data", (chunk: Buffer) => {
				if (tooLarge) return;
				chunks.push(chunk);
				size += chunk.length;
				if (size > MAX_BODY_BYTES) {
					tooLarge = true;
					chunks.length = 0;
					req.destroy();
				}
			});
			req.on("end", () => {
				if (tooLarge) return resolve({ ok: false, tooLarge: true });
				try {
					const data = chunks.length > 0 ? Buffer.concat(chunks).toString("utf8") : "";
					resolve({ ok: true, tooLarge: false, value: data ? JSON.parse(data) : {} });
				} catch {
					resolve({ ok: false, tooLarge: false });
				}
			});
			req.on("error", () => resolve({ ok: false, tooLarge }));
			// Audit externe n°3 (F4) : un client qui ferme proprement en pleine
			// body déclenche `close` sans `end` ni `error` — résoudre quand
			// même (frame async suspendue sinon). Double resolve: sans effet.
			req.on("close", () => resolve({ ok: false, tooLarge: tooLarge }));
		});
	}

	/** The quiz pool WITHOUT the answer index — grading happens server-side. */
	function quizPool(db: DeckData): QuizPoolItem[] {
		return db.quizzes.map((q) => {
			const last = q.attempts[q.attempts.length - 1];
			return {
				id: q.id,
				question: q.question,
				options: q.options,
				tags: q.tags,
				kind: q.kind,
				lessonId: q.lessonId,
				lesson: db.lessons.find((l) => l.id === q.lessonId)?.title ?? "",
				attempts: q.attempts.length,
				lastAt: last ? last.at : null,
				firstCorrect: q.attempts.length > 0 ? q.attempts[0].correct : null,
				lastCorrect: last ? last.correct : null,
				// Anti-leak: the answer is sent only once the learner got it right;
				// a missed question stays a real retry (lwc port).
				reveal: last && last.correct ? { answer: q.options[q.answerIndex], explanation: q.explanation } : null,
			};
		});
	}

	/** Full state for the page — never contains an answer before it is earned. */
	function state(): unknown {
		const dir = opts.getDeckDir();
		const db = loadDeck(dir);
		const mode = loadConfig().mode; // config.ts owns mode (D22); merge for the page
		return {
			stamp: stamp(),
			mode,
			lives: liveLessons(dir),
			progress: { ...progress(dir), mode },
			// Flashcard backs are stripped here; POST /api/reveal serves them
			// one by one, after the explicit "show answer" action (invariant 4).
			due: dueCards(dir, { limit: 100 }).map((c): DueCardView => ({ ...c, back: null })),
			quizzes: quizPool(db),
			lessons: db.lessons.slice().reverse(),
		};
	}

	async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		// Audit release M2: DNS-rebinding sends a controlled Host header, so the
		// Origin==Host check alone is bypassable. Allowlist the Host on EVERY
		// route before anything else is served.
		{
			// In reuse mode `running` is null: the Host port is the reused URL's port.
			const port =
				running?.port ??
				(reusedUrl !== null ? Number(new URL(reusedUrl).port) : opts.getPort());
			if (!isAllowedHost(req.headers.host, port)) {
				return send(res, 403, { error: "forbidden host" });
			}
		}
		let url: URL;
		try {
			url = new URL(req.url ?? "/", `http://${HOST}`);
		} catch {
			return send(res, 400, { error: "bad request" });
		}
		try {
			if (req.method === "GET" && url.pathname === "/") {
				return send(res, 200, readPage(), "text/html; charset=utf-8");
			}
			if (req.method === "GET" && url.pathname === "/api/health") {
				return send(res, 200, { app: APP_ID, build: buildFingerprint(), lastSeen });
			}
			// Cheap poll: the page asks for the stamp and refetches state only on change.
			if (req.method === "GET" && url.pathname === "/api/stamp") {
				lastSeen = Date.now();
				return send(res, 200, { stamp: stamp() });
			}
			if (req.method === "GET" && url.pathname === "/api/state") {
				lastSeen = Date.now();
				return send(res, 200, state());
			}
			if (req.method === "POST") {
				// Cross-site writes are rejected: browsers always send Origin on POST.
				const origin = req.headers.origin;
				if (typeof origin === "string" && origin !== "") {
					let originHost: string | null = null;
					try {
						originHost = new URL(origin).host;
					} catch {
						originHost = null;
					}
					if (originHost === null || originHost !== req.headers.host) {
						return send(res, 403, { error: "forbidden" });
					}
				}
				const body = await readBody(req);
				if (body.tooLarge) return; // socket destroyed: no response at all
				if (!body.ok) return send(res, 400, { error: "invalid JSON" });
				const data = (body.value ?? {}) as Record<string, unknown>;
				const dir = opts.getDeckDir();
				if (url.pathname === "/api/grade") {
					// Grading is server-side (invariant 3).
					return send(res, 200, gradeCard(dir, {
						card_id: typeof data.card_id === "string" ? data.card_id : "",
						grade: data.grade as Grade,
					}));
				}
				if (url.pathname === "/api/answer") {
					// The ONLY grading path for dashboard answers; the response carries
					// correct + the right answer + explanation — at this moment only.
					return send(res, 200, answerQuiz(dir, {
						quiz_id: typeof data.quiz_id === "string" ? data.quiz_id : "",
						chosen_index: typeof data.chosen_index === "number" ? data.chosen_index : Number.NaN,
						source: "dashboard",
					}));
				}
				if (url.pathname === "/api/reveal") {
					// Flashcard back, after the explicit "show answer" action only.
					const cardId = typeof data.card_id === "string" ? data.card_id : "";
					const card = loadDeck(dir).cards.find((c) => c.id === cardId);
					if (!card) return send(res, 404, { error: "not found" });
					return send(res, 200, { card_id: card.id, back: card.back });
				}
				return send(res, 404, { error: "not found" });
			}
			// No route maps a URL path to the filesystem: traversal is a fixed 404.
			return send(res, 404, { error: "not found" });
		} catch (error) {
			// A server error must never crash pi.
			return send(res, 400, { error: error instanceof Error ? error.message : String(error) });
		}
	}

	async function start(): Promise<string | null> {
		try {
			if (running) return running.url;
			if (starting) return starting;
			const gen = generation;
			let promise!: Promise<string | null>;
			promise = (async (): Promise<string | null> => {
				try {
					const base = opts.getPort();
					if (!Number.isInteger(base) || base < 1 || base > 65535) return null;
					const myBuild = buildFingerprint();
					for (let port = base; port < base + PORT_SCAN && port <= 65535; port += 1) {
						try {
							const other = await probeHealth(port);
							if (gen !== generation) return null; // stop() during the probe
							if (other && other.app === APP_ID && other.build === myBuild) {
								// Another session already serves this exact build: reuse it,
								// never start a second one (never mix versions either).
								reusedUrl = `http://${HOST}:${port}/`;
								return reusedUrl;
							}
							const server = http.createServer((req, res) => {
								void handle(req, res);
							});
							const ok = await listenLoopback(server, port);
							if (gen !== generation) {
								// stop() landed while listen() was binding: close it now.
								closeServer(server);
								return null;
							}
							if (ok) {
								server.unref(); // never keep the pi process alive just for the dashboard
								running = { server, url: `http://${HOST}:${port}/`, port };
								return running.url;
							}
						} catch {
							// Port busy or probe failed: scan the next one.
						}
					}
					return null;
				} catch {
					return null;
				} finally {
					if (starting === promise) starting = null;
				}
			})();
			starting = promise;
			return await promise;
		} catch {
			return null; // start() NEVER throws
		}
	}

	function url(): string | null {
		return running ? running.url : reusedUrl;
	}

	function owned(): boolean {
		return running !== null;
	}

	function stop(): void {
		generation += 1; // abort any in-flight start (it closes its own socket)
		starting = null;
		const current = running;
		running = null;
		reusedUrl = null;
		if (!current) return; // idempotent
		closeServer(current.server);
	}

	return { start, url, stop, owned };
}

/**
 * Open the dashboard in the system browser: detached, never blocking.
 * Returns false only when the spawn itself fails.
 */
export function openBrowser(url: string): boolean {
	try {
		const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
		const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
		const child = spawn(cmd, args, { stdio: "ignore", detached: true });
		child.on("error", () => {
			/* xdg-open missing etc.: the URL is still shown in the widget */
		});
		child.unref();
		return true;
	} catch {
		return false;
	}
}
