import { LIMITS, cut } from "./protocol.js";
// src/core.ts
const defineCatalog = (catalog) => catalog;
/** Bytes that may leave with a page that closes, all requests together: browsers refuse what goes past 64 KB. */
const CLOSING_BYTES = 6e4;
/** More, for a small batch only: the end of the session may come just after a page hidden with a long queue. */
const LAST_BYTES = 2e3;
/** Bytes per batch, its envelope aside: two full ones leave with the page. */
const BATCH_BYTES = 28e3;
const FLUSH_EVERY = 3e4;
const ERROR_DELAY = 1e3;
const SAME_ERROR = 5;
const ALL_ERRORS = 50;
const bytesOf = (text) => new TextEncoder().encode(text).length;
/** Keeps what the collector does: a value that JSON refuses (`BigInt`, a loop) would block the whole queue. */
function clean(extra) {
	if (!extra) return void 0;
	const data = {};
	for (const [key, value] of Object.entries(extra)) if (typeof value === "string") data[key] = cut(value, LIMITS.text);
	else if (typeof value === "number" || typeof value === "boolean") data[key] = value;
	return data;
}
/** Name, message and stack of whatever was thrown. */
function describe(error) {
	if (error instanceof Error) return {
		name: cut(String(error.name || "Error"), LIMITS.name),
		message: cut(String(error.message), LIMITS.message),
		...error.stack ? { stack: cut(String(error.stack), LIMITS.stack) } : {}
	};
	let message;
	try {
		message = typeof error === "string" ? error : JSON.stringify(error) ?? String(error);
	} catch {
		message = Object.prototype.toString.call(error);
	}
	return {
		name: "NonError",
		message: cut(message, LIMITS.message)
	};
}
/** Queue of signals, sent in batches. Nothing here throws into the application. */
var Core = class {
	queue = [];
	/** Batches already built: sent again as they are, so that the database recognises a copy. */
	batches = [];
	/** The last sending asked for, while it runs. False once settled: the server does not answer. */
	sending;
	/** Bytes on their way with a page that closes. */
	leaving = 0;
	soon = false;
	errors = {
		since: 0,
		all: 0,
		same: /* @__PURE__ */ new Map()
	};
	options;
	platform;
	constructor(options, platform) {
		this.options = options;
		this.platform = platform;
		if (options.endpoint) this.tick();
	}
	tick() {
		this.platform.later(() => {
			this.flush();
			this.tick();
		}, FLUSH_EVERY);
	}
	get pending() {
		return this.queue.length + this.batches.reduce((n, b) => n + b.signals.length, 0);
	}
	get enabled() {
		if (!this.options.endpoint) return false;
		try {
			return this.options.enabled?.() ?? true;
		} catch {
			return false;
		}
	}
	add(kind, name, rest = {}) {
		if (!this.enabled) return this.clear();
		this.queue.push({
			t: this.platform.now(),
			kind,
			name,
			...rest
		});
		this.trim();
	}
	addError(error, extra, scope = {}) {
		if (!this.enabled) return this.clear();
		const { name, message, stack } = describe(error);
		if (!this.allow(`${name}: ${message}`)) return;
		const data = clean(extra);
		this.add("error", name, {
			level: "error",
			message,
			...stack ? { stack } : {},
			...data ? { data } : {},
			...scope
		});
		if (this.soon) return;
		this.soon = true;
		this.platform.later(() => {
			this.soon = false;
			this.flush();
		}, ERROR_DELAY);
	}
	/** An error thrown at every frame must neither fill the queue nor the database. */
	allow(key) {
		const { errorWindow, now } = this.platform;
		if (errorWindow !== null && now() - this.errors.since > errorWindow) this.errors = {
			since: now(),
			all: 0,
			same: /* @__PURE__ */ new Map()
		};
		const same = this.errors.same.get(key) ?? 0;
		if (same >= SAME_ERROR || this.errors.all >= ALL_ERRORS) return false;
		this.errors.same.set(key, same + 1);
		this.errors.all++;
		return true;
	}
	trim() {
		while (this.pending > 600 && this.batches.length && !this.sending) this.batches.shift();
		const extra = this.pending - 600;
		if (extra > 0) this.queue.splice(0, extra);
	}
	/** Statistics switched off: what waits is dropped. */
	clear() {
		this.queue = [];
		this.batches = [];
	}
	build() {
		while (this.queue.length) {
			let bytes = 0;
			let count = 0;
			for (const signal of this.queue) {
				bytes += bytesOf(JSON.stringify(signal)) + 1;
				if (count === 150 || count > 0 && bytes > BATCH_BYTES) break;
				count++;
			}
			this.batches.push({
				id: this.platform.id(),
				sentAt: 0,
				source: this.platform.source,
				release: this.options.release,
				...this.platform.identity(),
				signals: this.queue.splice(0, count)
			});
		}
	}
	/** True when the batch is settled: stored, or refused for good. */
	async deliver(batch, closing) {
		let size = 0;
		try {
			const body = JSON.stringify({
				...batch,
				sentAt: this.platform.now()
			});
			if (closing) {
				const bytes = bytesOf(body);
				if (this.leaving + bytes > CLOSING_BYTES + (bytes < LAST_BYTES ? LAST_BYTES : 0)) return false;
				this.leaving += size = bytes;
			}
			const { ok, status } = await this.platform.send(body, closing);
			if (!ok && status !== 400 && status !== 413) return false;
		} catch {
			return false;
		} finally {
			this.leaving -= size;
		}
		this.batches = this.batches.filter((b) => b !== batch);
		return true;
	}
	/** Sends what waits, one batch after the other. False at the first failure, where it stops. */
	async drain() {
		try {
			let ok = true;
			if (this.enabled) this.build();
			for (const batch of this.batches) {
				if (!ok || !this.enabled) break;
				if (this.batches.includes(batch)) ok = await this.deliver(batch, false);
			}
			if (!this.enabled) this.clear();
			return ok;
		} catch {
			return false;
		}
	}
	/**
	* Resolves once what waited is sent, or could not be. A call made during another takes its turn after it, and gives
	* up with it: when the server is down, nobody waits for more than one request. `closing`: the page is going away,
	* so every request leaves at once, the newest signals first, as far as the browser allows; one already on its way
	* leaves again, and the database drops the copy.
	*/
	async flush(closing = false) {
		try {
			if (!this.enabled) return this.clear();
			if (closing) {
				this.build();
				await Promise.all([...this.batches].reverse().map((b) => this.deliver(b, true)));
				return;
			}
			const turn = this.sending?.then((ok) => ok && this.drain()) ?? this.drain();
			this.sending = turn;
			await turn;
			if (this.sending === turn) this.sending = void 0;
		} catch {}
	}
};
/** Runs what an application asked. A failure here is never its problem. */
function safe(job) {
	try {
		job();
	} catch {}
}
/** The calls an application makes. `scope` is set on every signal: the session and trace of a request. */
function reporter(core, scope = {}) {
	const add = (kind, name, extra, rest = {}) => safe(() => {
		const data = clean(extra);
		core.add(kind, cut(name, LIMITS.name), {
			...data ? { data } : {},
			...rest,
			...scope
		});
	});
	const log = (level) => (name, extra) => safe(() => {
		const { message, ...data } = extra ?? {};
		add("log", name, data, {
			level,
			...message && typeof message === "string" ? { message: cut(message, LIMITS.message) } : {}
		});
	});
	return {
		event: (name, ...args) => add("event", name, args[0]),
		error: (error, extra) => safe(() => core.addError(error, extra, scope)),
		metric: (name, value, extra) => {
			if (Number.isFinite(value)) add("metric", name, extra, { value });
		},
		log: {
			debug: log("debug"),
			info: log("info"),
			warn: log("warn"),
			error: log("error")
		}
	};
}
/** Random id. `getRandomValues` also exists on plain http, unlike `randomUUID`. */
function randomId(length = 16) {
	const letters = "0123456789abcdefghijklmnopqrstuvwxyz";
	return Array.from(crypto.getRandomValues(new Uint8Array(length)), (b) => letters[b % 36]).join("");
}
export { reporter as a, randomId as i, clean as n, safe as o, defineCatalog as r, Core as t };
