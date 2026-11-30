/**
 * Tests focalisés du serveur dashboard (série d'audit externe).
 * Le gros du comportement est couvert par les E2E RPC réels ; ici on rejoue
 * les vecteurs qui exigent un contrôle octet par octet du socket.
 *
 * Ports éphémères + page unique par test : aucun serveur d'un run précédent
 * n'est réutilisé (le BUILD dépend de la page).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import net from "node:net";
import path from "node:path";

// Other test files call mock.module("../src/dashboard-server.ts", ...) and Bun
// shares that mock process-wide; the query suffix always resolves the real file.
const { computeBuildFingerprint, createDashboard, isAllowedHost } = (await import(
	// @ts-expect-error Bun-only module specifier (tsc cannot resolve the ?suffix)
	"../src/dashboard-server.ts?server-test"
)) as typeof import("../src/dashboard-server.ts");

const PAGE = "<!doctype html><title>lb</title>";
let pageSeq = 0;

function uniquePage(label: string): string {
	pageSeq += 1;
	return `${PAGE}<p>${label}-${pageSeq}-${process.pid}</p>`;
}

function tmpDeckDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-server-test-"));
}

/** A free loopback port (bound then released; no fixed port can collide). */
function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address() as net.AddressInfo;
			server.close(() => resolve(address.port));
		});
	});
}

async function startDashboard(dir: string, page = uniquePage("dash"), base?: number) {
	const port = base ?? (await freePort());
	const dash = createDashboard({ getDeckDir: () => dir, getPort: () => port, getPage: () => page });
	const url = await dash.start();
	assert.ok(url, "dashboard started");
	return { dash, url: url as string, port: Number(new URL(url as string).port) };
}

interface RawResponse {
	status: number;
	headers: string;
	body: string;
}

/** Decode a chunked body accumulated as latin1 (status/header tests read ASCII). */
function dechunk(body: string): string {
	let out = "";
	let index = 0;
	while (index < body.length) {
		const lineEnd = body.indexOf("\r\n", index);
		if (lineEnd < 0) break;
		const size = Number.parseInt(body.slice(index, lineEnd), 16);
		if (!Number.isFinite(size) || size <= 0) break;
		out += body.slice(lineEnd + 2, lineEnd + 2 + size);
		index = lineEnd + 2 + size + 2;
	}
	return out;
}

/** Raw HTTP request: lets the test control Host/Origin/path and read headers. */
function rawHttp(
	port: number,
	method: string,
	target: string,
	options: { host?: string; origin?: string; body?: string } = {},
): Promise<RawResponse> {
	return new Promise((resolve) => {
		const sock = net.connect(port, "127.0.0.1");
		let data = "";
		let done = false;
		const finish = (): void => {
			if (done) return;
			done = true;
			const split = data.indexOf("\r\n\r\n");
			const headers = split >= 0 ? data.slice(0, split) : data;
			let body = split >= 0 ? data.slice(split + 4) : "";
			if (/transfer-encoding:\s*chunked/i.test(headers)) body = dechunk(body);
			const match = headers.match(/^HTTP\/1\.1 (\d+)/);
			resolve({ status: match ? Number(match[1]) : 0, headers, body });
		};
		sock.on("error", finish);
		sock.on("close", finish);
		sock.on("data", (chunk) => (data += chunk.toString("latin1")));
		sock.on("connect", () => {
			const body = options.body ?? "";
			const lines = [
				`${method} ${target} HTTP/1.1`,
				`Host: ${options.host ?? `127.0.0.1:${port}`}`,
			];
			if (options.origin !== undefined) lines.push(`Origin: ${options.origin}`);
			if (body !== "") lines.push("Content-Type: application/json");
			lines.push(`Content-Length: ${Buffer.byteLength(body)}`, "Connection: close");
			sock.write(lines.join("\r\n") + "\r\n\r\n");
			if (body !== "") sock.write(body);
			sock.end();
		});
	});
}

/** POST brut : le corps est écrit en DEUX fois, octets fournis tels quels. */
function rawPost(port: number, body1: Buffer, body2: Buffer): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const sock = net.connect(port, "127.0.0.1");
		sock.on("error", reject);
		const head = `POST /api/answer HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${body1.length + body2.length}\r\nConnection: close\r\n\r\n`;
		sock.on("connect", () => {
			sock.write(head);
			sock.write(body1);
			// la moitié de la paire éventuellement coupée par TCP arrive APRÈS
			setTimeout(() => {
				sock.write(body2);
				sock.end();
			}, 60);
		});
		let data = "";
		sock.on("data", (c) => (data += c.toString("latin1")));
		sock.on("close", () => {
			const m = data.match(/^HTTP\/1\.1 (\d+)/);
			resolve({ status: m ? Number(m[1]) : 0, body: data });
		});
	});
}

test("audit F7: corps JSON coupé AU MILIEU d'un caractère UTF-8 → parsé quand même (200, pas invalid-JSON)", async () => {
	const dir = tmpDeckDir();
	const { createLesson, addItems, loadDeck } = await import("../src/deck.ts");
	try {
		// Un vrai quiz : la réponse doit être un 200 noté côté serveur.
		const lesson = createLesson(dir, { title: "T", goal: "g" }, "/tmp/x");
		addItems(dir, { lesson_id: lesson.id, quiz: [{ question: "Q éé?", options: ["voilà", "non"], answer_index: 1, explanation: "explication é" }] });
		const quiz = loadDeck(dir).quizzes[0];
		const { dash, port } = await startDashboard(dir, uniquePage("f7"));
		try {
			// "é" = C3 A9 ; C3 dans le chunk 1, A9 dans le chunk 2 (coupe TCP simulée).
			// Avant F7, chaque chunk était décodé isolément → U+FFFD → invalid JSON 400.
			const full = Buffer.from(`{"quiz_id":"${quiz.id}","chosen_index":1,"custom":"éé"}`, "utf8");
			const splitAt = full.indexOf(Buffer.from("éé", "utf8")) + 1; // coupe entre C3 et A9
			const r = await rawPost(port, full.subarray(0, splitAt), full.subarray(splitAt));
			assert.equal(r.status, 200, `le corps coupé doit être parsé : ${r.body.slice(0, 120)}`);
			assert.ok(!r.body.includes("invalid JSON"), "jamais l'erreur invalid JSON");
		} finally {
			dash.stop();
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("audit n°3 F4: un POST avorté (Content-Length, demi-corps, close) ne laisse rien en suspens", async () => {
	const dir = tmpDeckDir();
	const { dash, port } = await startDashboard(dir, uniquePage("f4"));
	try {
		// avorté : Content-Length annonce 50, on envoie 10 puis on ferme proprement
		const aborted = net.connect(port, "127.0.0.1");
		await new Promise((res) => aborted.on("connect", res));
		aborted.write(`POST /api/answer HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 50\r\n\r\n{"quiz`);
		aborted.end(); // close PROPRE du côté client (FIN), sans error
		// « finish » = l'écriture est partie ; le serveur, lui, n'a jamais de `end`
		// HTTP — c'est exactement le cas F4 (frame async en suspens côté serveur).
		await new Promise((res) => aborted.on("finish", res));
		// le serveur doit répondre normalement juste après
		const after = await fetch(`http://127.0.0.1:${port}/api/health`);
		assert.equal(after.status, 200, "le serveur survit à la requête avortée");
	} finally {
		dash.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("/api/state hides answers: no answerIndex, due back null, reveal null before answering", async () => {
	const dir = tmpDeckDir();
	try {
		const { createLesson, addItems, loadDeck, saveDeck } = await import("../src/deck.ts");
		const lesson = createLesson(dir, { title: "T", goal: "g" }, "/tmp/x");
		const added = addItems(dir, {
			lesson_id: lesson.id,
			quiz: [{ question: "Q?", options: ["a", "b"], answer_index: 1, explanation: "expl" }],
			flashcards: [{ front: "front", back: "secret back" }],
		});
		const quizId = added.quizzes[0]!.id;
		const deck = loadDeck(dir);
		deck.cards[0]!.due = Date.now() - 1_000; // make the card due now
		saveDeck(deck, dir);
		const { dash, port } = await startDashboard(dir, uniquePage("state"));
		try {
			const state = await rawHttp(port, "GET", "/api/state");
			assert.equal(state.status, 200);
			assert.equal(state.body.includes("answerIndex"), false, "answerIndex never leaves the server");
			const parsed = JSON.parse(state.body) as {
				quizzes: Array<Record<string, unknown>>;
				due: Array<Record<string, unknown>>;
			};
			assert.equal(parsed.quizzes[0]!.reveal, null);
			assert.equal(parsed.quizzes[0]!.correctIndex, undefined);
			assert.equal(parsed.due.length, 1);
			assert.equal(parsed.due[0]!.back, null, "flashcard back stripped");

			// Wrong answer: still no reveal (a miss is a real retry).
			const wrong = await rawHttp(port, "POST", "/api/answer", {
				body: JSON.stringify({ quiz_id: quizId, chosen_index: 0 }),
			});
			assert.equal(wrong.status, 200);
			assert.equal((JSON.parse(wrong.body) as { correct: boolean }).correct, false);
			const beforeCorrect = JSON.parse((await rawHttp(port, "GET", "/api/state")).body) as {
				quizzes: Array<Record<string, unknown>>;
			};
			assert.equal(beforeCorrect.quizzes[0]!.reveal, null);

			// Correct answer: the response carries it, then /api/state reveals it.
			const correct = await rawHttp(port, "POST", "/api/answer", {
				body: JSON.stringify({ quiz_id: quizId, chosen_index: 1 }),
			});
			assert.equal(correct.status, 200);
			const graded = JSON.parse(correct.body) as { correct: boolean; correct_answer: string; explanation: string };
			assert.equal(graded.correct, true);
			assert.equal(graded.correct_answer, "b");
			assert.equal(graded.explanation, "expl");
			const after = JSON.parse((await rawHttp(port, "GET", "/api/state")).body) as {
				quizzes: Array<Record<string, unknown>>;
			};
			assert.deepEqual(after.quizzes[0]!.reveal, { answer: "b", explanation: "expl" });
		} finally {
			dash.stop();
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("HTML page sends clickjacking headers (CSP frame-ancestors + X-Frame-Options)", async () => {
	const dir = tmpDeckDir();
	try {
		const { dash, port } = await startDashboard(dir, uniquePage("headers"));
		try {
			const page = await rawHttp(port, "GET", "/");
			assert.equal(page.status, 200);
			assert.match(page.headers, /content-security-policy:[^\r\n]*frame-ancestors 'none'/i);
			assert.match(page.headers, /x-frame-options:\s*DENY/i);
		} finally {
			dash.stop();
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("Host/Origin allowlist: cross-site host or origin → 403, localhost allowed", async () => {
	const dir = tmpDeckDir();
	try {
		const { dash, port } = await startDashboard(dir, uniquePage("host"));
		try {
			const badHost = await rawHttp(port, "GET", "/api/health", { host: "evil.example" });
			assert.equal(badHost.status, 403);

			const localhost = await rawHttp(port, "GET", "/api/health", { host: `localhost:${port}` });
			assert.equal(localhost.status, 200);

			const badOrigin = await rawHttp(port, "POST", "/api/grade", {
				origin: "http://evil.example",
				body: "{}",
			});
			assert.equal(badOrigin.status, 403);

			// Port 80 accepts the implicit-port Host forms; other ports do not.
			assert.equal(isAllowedHost("127.0.0.1", 80), true);
			assert.equal(isAllowedHost("localhost", 80), true);
			assert.equal(isAllowedHost("127.0.0.1:80", 80), true);
			assert.equal(isAllowedHost("127.0.0.1", 4747), false);
			assert.equal(isAllowedHost("evil.example:80", 80), false);
		} finally {
			dash.stop();
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("URL traversal and unknown routes are a fixed 404; invalid JSON is 400", async () => {
	const dir = tmpDeckDir();
	try {
		const { dash, port } = await startDashboard(dir, uniquePage("routes"));
		try {
			for (const target of [
				"/../../etc/passwd",
				"/%2e%2e%2f%2e%2e%2fetc/passwd",
				"/dashboard/../src/config.ts",
				"/api/nope",
			]) {
				const res = await rawHttp(port, "GET", target);
				assert.equal(res.status, 404, target);
				assert.equal(res.body.includes("root:"), false, target);
			}

			const invalid = await rawHttp(port, "POST", "/api/answer", { body: "{" });
			assert.equal(invalid.status, 400);
			assert.match(invalid.body, /invalid JSON/);

			const missingCard = await rawHttp(port, "POST", "/api/reveal", {
				body: JSON.stringify({ card_id: "card_missing" }),
			});
			assert.equal(missingCard.status, 404);
		} finally {
			dash.stop();
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("POST body over 1 Mo destroys the socket, server still answers", async () => {
	const dir = tmpDeckDir();
	try {
		const { dash, port } = await startDashboard(dir, uniquePage("big-body"));
		try {
			const huge = `{"x":"${"a".repeat(1_100_000)}"}`;
			const res = await rawHttp(port, "POST", "/api/answer", { body: huge });
			assert.equal(res.status, 0, "no HTTP response for an oversized body");
			const health = await rawHttp(port, "GET", "/api/health");
			assert.equal(health.status, 200);
		} finally {
			dash.stop();
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("concurrent start() returns the same URL and one owned listener", async () => {
	const dir = tmpDeckDir();
	try {
		const port = await freePort();
		const page = uniquePage("concurrent");
		const dash = createDashboard({ getDeckDir: () => dir, getPort: () => port, getPage: () => page });
		try {
			// Two starts before either resolves share one listener.
			const [first, second] = await Promise.all([dash.start(), dash.start()]);
			assert.equal(first, `http://127.0.0.1:${port}/`);
			assert.equal(second, first);
			assert.equal(dash.owned?.(), true);
			assert.equal(await dash.start(), first); // later calls stay idempotent

			// A second handle with the same BUILD reuses that listener, not a new one.
			const otherDash = createDashboard({ getDeckDir: () => dir, getPort: () => port, getPage: () => page });
			const otherUrl = await otherDash.start();
			assert.equal(otherUrl, first);
			assert.equal(otherDash.owned?.(), false);
			otherDash.stop();
			assert.equal(dash.url(), first, "detached stop never closes the owner's server");
			const health = await rawHttp(port, "GET", "/api/health");
			assert.equal(health.status, 200);
		} finally {
			dash.stop();
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("same-BUILD reuse on a scanned port checks Host against that scanned port", async () => {
	const dir = tmpDeckDir();
	const base = await freePort();
	const foreign = http.createServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ app: "foreign" }));
	});
	await new Promise<void>((resolve) => foreign.listen(base, "127.0.0.1", () => resolve()));
	const page = uniquePage("scanned");
	const first = createDashboard({ getDeckDir: () => dir, getPort: () => base, getPage: () => page });
	let reuse: ReturnType<typeof createDashboard> | null = null;
	try {
		const url = await first.start();
		assert.ok(url);
		const port = Number(new URL(url as string).port);
		assert.ok(port > base, "the foreign server is skipped");

		reuse = createDashboard({ getDeckDir: () => dir, getPort: () => base, getPage: () => page });
		assert.equal(await reuse.start(), url);
		assert.equal(reuse.owned?.(), false);

		const health = await rawHttp(port, "GET", "/api/health");
		assert.equal(health.status, 200, "the reused scanned port is an allowed Host");
		assert.equal((JSON.parse(health.body) as { app: string }).app, "pi-compagnon");
	} finally {
		reuse?.stop();
		first.stop();
		foreign.closeAllConnections();
		await new Promise<void>((resolve) => foreign.close(() => resolve()));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("stop() during start() resolves null and a later start binds normally", async () => {
	const dir = tmpDeckDir();
	const port = await freePort();
	// Occupied by a non-HTTP listener: the health probe stays pending.
	const sockets: net.Socket[] = [];
	const blocker = net.createServer((socket) => sockets.push(socket));
	await new Promise<void>((resolve) => blocker.listen(port, "127.0.0.1", () => resolve()));
	try {
		const dash = createDashboard({ getDeckDir: () => dir, getPort: () => port, getPage: () => uniquePage("stop-start") });
		const pending = dash.start();
		dash.stop(); // generation bump while the probe is in flight
		assert.equal(await pending, null);
		assert.equal(dash.url(), null);
		assert.equal(dash.owned?.(), false);
		assert.doesNotThrow(() => dash.stop());

		for (const socket of sockets) socket.destroy();
		await new Promise<void>((resolve) => blocker.close(() => resolve()));

		const url = await dash.start();
		assert.equal(url, `http://127.0.0.1:${port}/`);
		assert.equal(dash.owned?.(), true);
		dash.stop();
		assert.equal(dash.url(), null);
	} finally {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((resolve) => blocker.close(() => resolve()));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("BUILD fingerprint changes when page or deck/config sources change", () => {
	const one = computeBuildFingerprint("<html>", ["server", "deck-v1", "config"]);
	const same = computeBuildFingerprint("<html>", ["server", "deck-v1", "config"]);
	const otherDeck = computeBuildFingerprint("<html>", ["server", "deck-v2", "config"]);
	const otherConfig = computeBuildFingerprint("<html>", ["server", "deck-v1", "config-v2"]);
	const otherPage = computeBuildFingerprint("<html>2", ["server", "deck-v1", "config"]);
	assert.equal(one, same);
	assert.notEqual(one, otherDeck);
	assert.notEqual(one, otherConfig);
	assert.notEqual(one, otherPage);
	assert.match(one, /^[0-9a-f]{12}$/);
});
