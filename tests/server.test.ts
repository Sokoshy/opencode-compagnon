/**
 * Tests focalisés du serveur dashboard (série d'audit externe).
 * Le gros du comportement est couvert par les E2E RPC réels ; ici on rejoue
 * les vecteurs qui exigent un contrôle octet par octet du socket.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { createDashboard } from "../src/dashboard-server.ts";

const PAGE = "<!doctype html><title>lb</title>";

function tmpDeckDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-server-test-"));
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
	// Un vrai quiz : la réponse doit être un 200 noté côté serveur.
	const { createLesson, addItems, loadDeck } = await import("../src/deck.ts");
	const lesson = createLesson(dir, { title: "T", goal: "g" }, "/tmp/x");
	addItems(dir, { lesson_id: lesson.id, quiz: [{ question: "Q éé?", options: ["voilà", "non"], answer_index: 1, explanation: "explication é" }] });
	const quiz = loadDeck(dir).quizzes[0];
	const dash = createDashboard({ getDeckDir: () => dir, getPort: () => 4917, getPage: () => PAGE });
	const url = await dash.start();
	const port = Number(new URL(url!).port);
	// "é" = C3 A9 ; C3 dans le chunk 1, A9 dans le chunk 2 (coupe TCP simulée).
	// Avant F7, chaque chunk était décodé isolément → U+FFFD → invalid JSON 400.
	const full = Buffer.from(`{"quiz_id":"${quiz.id}","chosen_index":1,"custom":"éé"}`, "utf8");
	const splitAt = full.indexOf(Buffer.from("éé", "utf8")) + 1; // coupe entre C3 et A9
	const r = await rawPost(port, full.subarray(0, splitAt), full.subarray(splitAt));
	assert.equal(r.status, 200, `le corps coupé doit être parsé : ${r.body.slice(0, 120)}`);
	assert.ok(!r.body.includes("invalid JSON"), "jamais l'erreur invalid JSON");
	dash.stop();
	fs.rmSync(dir, { recursive: true, force: true });
});

test("audit n°3 F4: un POST avorté (Content-Length, demi-corps, close) ne laisse rien en suspens", async () => {
	const dir = tmpDeckDir();
	const dash = createDashboard({ getDeckDir: () => dir, getPort: () => 4921, getPage: () => PAGE });
	const url = await dash.start();
	const port = Number(new URL(url!).port);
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
	dash.stop();
	fs.rmSync(dir, { recursive: true, force: true });
});
