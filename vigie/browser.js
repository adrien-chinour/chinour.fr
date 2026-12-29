import { a as reporter, i as randomId, n as clean, r as defineCatalog, t as Core } from "./core-033ecd33.js";
// src/vitals.ts
/** Layout shifts add up while they follow each other closely: the score is the worst such group. */
function shiftScore() {
	let worst = 0;
	let sum = 0;
	let first = 0;
	let last = 0;
	return ({ value, hadRecentInput, startTime }) => {
		if (hadRecentInput) return worst;
		if (sum && startTime - last < 1e3 && startTime - first < 5e3) sum += value;
		else {
			sum = value;
			first = startTime;
		}
		last = startTime;
		worst = Math.max(worst, sum);
		return worst;
	};
}
/** Slowest interaction, one slow outlier being ignored for every 50 interactions. */
function interactionDelay(durations) {
	const sorted = [...durations].sort((a, b) => b - a);
	return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length / 50))];
}
/** Watches the Core Web Vitals. The function returned reports them, once: call it when the page is hidden. */
function watchVitals(report) {
	let lcp;
	let cls;
	const interactions = /* @__PURE__ */ new Map();
	const score = shiftScore();
	const observe = (type, read, options = {}) => {
		try {
			if (!PerformanceObserver.supportedEntryTypes.includes(type)) return null;
			const observer = new PerformanceObserver((list) => list.getEntries().forEach(read));
			observer.observe({
				type,
				buffered: true,
				...options
			});
			return () => {
				observer.takeRecords().forEach(read);
				observer.disconnect();
			};
		} catch {
			return null;
		}
	};
	const observers = [
		observe("largest-contentful-paint", (e) => lcp = e.startTime),
		observe("layout-shift", (e) => cls = score(e)),
		observe("event", (e) => {
			const id = e.interactionId;
			if (id) interactions.set(id, Math.max(interactions.get(id) ?? 0, e.duration));
		}, { durationThreshold: 40 })
	];
	if (observers[1]) cls ??= 0;
	let done = false;
	return () => {
		if (done) return;
		done = true;
		for (const stop of observers) stop?.();
		const inp = interactionDelay(interactions.values());
		if (lcp !== void 0) report("web_vital_lcp", Math.round(lcp));
		if (cls !== void 0) report("web_vital_cls", Math.round(cls * 1e3) / 1e3);
		if (inp !== void 0) report("web_vital_inp", Math.round(inp));
	};
}
// src/browser.ts
/** Longest life of a device id, never extended by a visit (CNIL recommendation). */
const DEVICE_LIFE = 33696e6;
/** The device id, created at the first batch: a user who refused leaves no trace. */
function deviceId(storage, key, now) {
	try {
		const [id, since] = (storage.getItem(key) ?? "").split(".");
		const age = now - Number(since);
		if (id && age >= 0 && age < DEVICE_LIFE) return id;
		const fresh = randomId();
		storage.setItem(key, `${fresh}.${now}`);
		return fresh;
	} catch {
		return;
	}
}
/** Families only: the full User-Agent would help recognise a visitor. */
function agentOf(ua) {
	const first = (list) => list.find(([re]) => re.test(ua))?.[1] ?? "other";
	return {
		browser: first([
			[/Edg\//, "edge"],
			[/OPR\//, "opera"],
			[/Firefox\/|FxiOS/, "firefox"],
			[/Chrome\/|CriOS/, "chrome"],
			[/Safari\//, "safari"]
		]),
		os: first([
			[/Android/, "android"],
			[/iPhone|iPad/, "ios"],
			[/Windows/, "windows"],
			[/Mac OS X/, "macos"],
			[/Linux|CrOS/, "linux"]
		])
	};
}
/** The host alone of the page before, when it is another site: its address may say who the visitor is. */
function originOf() {
	try {
		const { hostname } = new URL(document.referrer);
		if (hostname && hostname !== location.hostname && !/^\[|^[\d.]+$/.test(hostname)) return { referrer: hostname };
	} catch {}
	return {};
}
function watchPages(core, route) {
	let last = "";
	const view = () => {
		try {
			const path = route(new URL(location.href));
			if (path === last) return;
			last = path;
			core.add("event", "page_view", { data: clean({ path }) ?? {} });
		} catch {}
	};
	const push = history.pushState.bind(history);
	history.pushState = (...args) => {
		push(...args);
		view();
	};
	addEventListener("popstate", view);
	view();
}
function createVigie(options) {
	const session = randomId();
	const { endpoint = "", project, persist = true, subject, route } = options;
	const auto = {
		session: true,
		errors: true,
		vitals: true,
		...options.auto
	};
	const core = new Core(options, {
		source: "browser",
		now: Date.now,
		id: randomId,
		later: (job, ms) => void setTimeout(job, ms),
		errorWindow: null,
		identity() {
			let device;
			let user;
			try {
				if (options.device) device = options.device();
				else device = persist ? deviceId(localStorage, `vigie.${project}`, Date.now()) : void 0;
			} catch {}
			try {
				user = subject?.();
			} catch {}
			return {
				session,
				...device && typeof device === "string" ? { device } : {},
				...user && typeof user === "string" ? { subject: user } : {}
			};
		},
		async send(body, closing) {
			const res = await fetch(endpoint, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body,
				keepalive: closing,
				signal: AbortSignal.timeout(1e4)
			});
			return {
				ok: res.ok,
				status: res.status
			};
		}
	});
	const vigie = reporter(core);
	const start = Date.now();
	if (auto.session) core.add("event", "session_start", { data: {
		...agentOf(navigator.userAgent),
		touch: matchMedia("(pointer: coarse)").matches,
		w: innerWidth,
		h: innerHeight,
		dpr: devicePixelRatio,
		lang: navigator.language,
		...originOf()
	} });
	if (auto.errors) {
		addEventListener("error", (e) => {
			if (e.error) vigie.error(e.error, { caught: false });
		});
		addEventListener("unhandledrejection", (e) => vigie.error(e.reason, { caught: false }));
	}
	if (route) watchPages(core, route);
	const vitals = auto.vitals ? watchVitals((name, value) => vigie.metric(name, value)) : void 0;
	document.addEventListener("visibilitychange", () => {
		if (!document.hidden) return;
		vitals?.();
		core.flush(true);
	});
	addEventListener("pagehide", () => {
		vitals?.();
		if (auto.session) core.add("event", "session_end", { data: { secs: Math.round((Date.now() - start) / 1e3) } });
		core.flush(true);
	});
	return {
		...vigie,
		headers: () => core.enabled ? { "X-Vigie-Session": session } : {},
		flush: (closing) => core.flush(closing)
	};
}
export { agentOf, createVigie, defineCatalog, deviceId };
