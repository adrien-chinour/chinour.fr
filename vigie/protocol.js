// src/protocol.ts
const KINDS = [
	"event",
	"log",
	"error",
	"metric",
	"span"
];
const LEVELS = [
	"debug",
	"info",
	"warn",
	"error"
];
const SOURCES = ["browser", "server"];
/** Bounds of a batch: what goes past them is cut or dropped, never stored. */
const LIMITS = {
	signals: 200,
	bytes: 262144,
	keys: 24,
	name: 120,
	text: 160,
	message: 500,
	stack: 8192
};
/** Cuts a text without leaving half of an emoji: the database refuses such a half, and the whole batch with it. */
const cut = (text, max) => text.slice(0, max).replace(/[\ud800-\udbff]$/, "");
/** The same, for what comes from outside: the SDKs already published may have cut an emoji. */
const received = (text, max) => cut(text, max).toWellFormed();
var InvalidBatch = class extends Error {};
const ID = /^[A-Za-z0-9_-]{6,64}$/;
const RELEASE = /^[0-9A-Za-z.+_-]{1,40}$/;
const KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const isId = (x) => typeof x === "string" && ID.test(x);
const isRecord = (x) => typeof x === "object" && x !== null && !Array.isArray(x);
const oneOf = (all, x) => all.find((v) => v === x);
function parseData(x) {
	if (!isRecord(x)) return void 0;
	const out = {};
	let count = 0;
	for (const [key, v] of Object.entries(x)) {
		if (!KEY.test(key)) continue;
		if (typeof v === "string") out[key] = received(v, LIMITS.text);
		else if (typeof v === "boolean" || typeof v === "number" && Number.isFinite(v)) out[key] = v;
		else continue;
		if (++count === LIMITS.keys) break;
	}
	return count ? out : void 0;
}
function parseSignal(x) {
	if (!isRecord(x)) return null;
	const kind = oneOf(KINDS, x.kind);
	if (!kind || typeof x.t !== "number" || !Number.isFinite(x.t)) return null;
	if (typeof x.name !== "string" || !x.name || x.name.length > LIMITS.name || CONTROL.test(x.name)) return null;
	const value = typeof x.value === "number" && Number.isFinite(x.value) ? x.value : void 0;
	if (value === void 0 && (kind === "metric" || kind === "span")) return null;
	const signal = {
		t: Math.round(x.t),
		kind,
		name: x.name.toWellFormed()
	};
	const level = oneOf(LEVELS, x.level);
	const data = parseData(x.data);
	if (level) signal.level = level;
	if (value !== void 0) signal.value = value;
	if (typeof x.message === "string") signal.message = received(x.message, LIMITS.message);
	if (typeof x.stack === "string") signal.stack = received(x.stack, LIMITS.stack);
	if (isId(x.session)) signal.session = x.session;
	if (isId(x.trace)) signal.trace = x.trace;
	if (data) signal.data = data;
	return signal;
}
/**
* Checks a batch. A malformed envelope is refused; a malformed signal is dropped, so that an older or newer client
* never loses the rest of its batch.
*/
function parseBatch(x) {
	if (!isRecord(x)) throw new InvalidBatch("not an object");
	const source = oneOf(SOURCES, x.source);
	if (!isId(x.id)) throw new InvalidBatch("id");
	if (!source) throw new InvalidBatch("source");
	if (typeof x.sentAt !== "number" || !Number.isFinite(x.sentAt)) throw new InvalidBatch("sentAt");
	if (typeof x.release !== "string" || !RELEASE.test(x.release)) throw new InvalidBatch("release");
	if (!Array.isArray(x.signals) || x.signals.length > LIMITS.signals) throw new InvalidBatch("signals");
	const batch = {
		id: x.id,
		sentAt: x.sentAt,
		source,
		release: x.release,
		signals: x.signals.map(parseSignal).filter((s) => s !== null)
	};
	for (const key of [
		"device",
		"session",
		"subject"
	]) {
		const id = x[key];
		if (id === void 0) continue;
		if (!isId(id)) throw new InvalidBatch(key);
		batch[key] = id;
	}
	return batch;
}
export { ID, InvalidBatch, KINDS, LEVELS, LIMITS, RELEASE, SOURCES, cut, parseBatch };
