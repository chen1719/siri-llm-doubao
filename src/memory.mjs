// SiriLLM 记忆层原型（纯逻辑，不依赖代理工具全局变量）。
// 集成时由调用方注入存储适配器：{ get(key), set(key, value), remove(key) }，
// 在 Shadowrocket/Surge 里对应 $persistentStore（经上游 deps.mjs 的 Storage）。
//
// 设计对照：
// - Codex memories：memory_summary.md 常驻注入 + MEMORY.md 按需检索
//   -> 这里 summary 常驻注入 + entries 按关键词召回。
// - Claude Code auto memory：MEMORY.md 索引（前 200 行/25KB）+ topic files 按需读，
//   四类 user/feedback/project/reference，/memory 可开关查看
//   -> 这里单键 JSON 里的 entries + type 字段 + 面板查看/删除/开关。
// - magpie：从结束的会话提炼、经确认后写入统一记忆库、语义嵌入在本机
//   -> iOS 脚本无后台进程、无嵌入模型，改为显式指令优先；自动提炼默认关，
//      开启后也只在回答完成后同步多花一次小请求，且条目带 source=auto 可整批清。

export const MEMORY_KEY = "SiriLLMMemory";

export const MEMORY_LIMITS = Object.freeze({
	maxEntries: 200, // 条目数上限
	maxEntryChars: 300, // 单条字数上限
	maxStoreChars: 60_000, // 全部条目正文合计上限（单键 JSON 远低于 4MB 存储上限）
	maxSummaryChars: 1_200, // 常驻注入的摘要上限
	maxRecallEntries: 8, // 一次最多召回几条
	maxRecallChars: 2_400, // 一次召回正文上限（约 1.2k token 量级，Siri 场景够用）
});

export const MEMORY_TYPES = Object.freeze(["user", "feedback", "project", "reference"]);

const emptyStore = () => ({ version: 1, summary: "", entries: [] });

/** 规范化任意读到的存储值；坏数据一律当空，绝不抛错影响回答。 */
export function normalizeStore(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyStore();
	const entries = Array.isArray(raw.entries)
		? raw.entries
				.filter(e => e && typeof e.text === "string" && e.text.trim())
				.map(e => ({
					id: typeof e.id === "string" && e.id ? e.id : makeId(e.text),
					text: e.text.trim().slice(0, MEMORY_LIMITS.maxEntryChars),
					type: MEMORY_TYPES.includes(e.type) ? e.type : "user",
					source: e.source === "auto" ? "auto" : "explicit",
					pinned: e.pinned === true,
					created: Number.isFinite(e.created) ? e.created : 0,
					updated: Number.isFinite(e.updated) ? e.updated : Number.isFinite(e.created) ? e.created : 0,
					hits: Number.isFinite(e.hits) ? e.hits : 0,
				}))
		: [];
	return {
		version: 1,
		summary: typeof raw.summary === "string" ? raw.summary.trim().slice(0, MEMORY_LIMITS.maxSummaryChars) : "",
		entries: fitEntries(entries),
	};
}

export function loadMemory(storage) {
	try {
		return normalizeStore(storage.get(MEMORY_KEY));
	} catch {
		return emptyStore();
	}
}

/** 写入；失败返回 false（记忆是尽力而为，绝不拖垮本次回答）。 */
export function saveMemory(storage, store) {
	try {
		const clean = normalizeStore(store);
		if (!clean.summary && clean.entries.length === 0) {
			storage.remove(MEMORY_KEY);
			return true;
		}
		return storage.set(MEMORY_KEY, clean) !== false;
	} catch {
		return false;
	}
}

function makeId(text) {
	let hash = 5381;
	for (const ch of text) hash = ((hash << 5) + hash + ch.codePointAt(0)) >>> 0;
	return `m${hash.toString(36)}`;
}

const normalizeText = text =>
	String(text ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/[\u3002\uff0e.\uff01!\uff1f?\uff1b;\uff0c,\u3001]+$/u, "");

/** 疑似秘密的内容不进记忆：密钥、令牌、密码、身份证、银行卡。宁可误拒，不可存下。 */
const SECRET_PATTERNS = [
	/\b(sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/,
	/\bBearer\s+[A-Za-z0-9._-]{16,}\b/i,
	/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./, // JWT
	/(\u5bc6\u7801|\u53e3\u4ee4|password|passwd|api[ _-]?key|\u5bc6\u94a5|\u4ee4\u724c|token)\s*[:\uff1a\u662f\u4e3a]?\s*\S+/i,
	/\b\d{17}[\dXx]\b/, // 身份证号
	/\b\d{16,19}\b/, // 银行卡号量级
];
export const looksSecret = text => SECRET_PATTERNS.some(re => re.test(text));

/** 超限淘汰：先淘汰最旧的 auto 条目，再最旧的普通条目；pinned 永不自动淘汰。 */
function fitEntries(entries) {
	let kept = [...entries];
	const totalChars = () => kept.reduce((sum, e) => sum + e.text.length, 0);
	while (kept.length > MEMORY_LIMITS.maxEntries || totalChars() > MEMORY_LIMITS.maxStoreChars) {
		const victim =
			kept.findIndex(e => !e.pinned && e.source === "auto") !== -1
				? kept.findIndex(e => !e.pinned && e.source === "auto")
				: kept.findIndex(e => !e.pinned);
		if (victim === -1) break;
		kept.splice(victim, 1);
	}
	return kept;
}

/**
 * 加入一条记忆。完全相同（规范化后）的不重复存，只刷新 updated。
 * 返回 { ok, store, entry?, reason? }；store 是新对象，不修改入参。
 */
export function addMemory(store, { text, type = "user", source = "explicit", pinned = false, now = Date.now() } = {}) {
	const clean = normalizeText(text).slice(0, MEMORY_LIMITS.maxEntryChars);
	if (!clean) return { ok: false, store, reason: "内容是空的" };
	if (looksSecret(clean)) return { ok: false, store, reason: "这条像是密钥或证件号码，不存进记忆" };
	const base = normalizeStore(store);
	const existing = base.entries.find(e => normalizeText(e.text) === clean);
	if (existing) {
		const entries = base.entries.map(e => (e.id === existing.id ? { ...e, updated: now, pinned: e.pinned || pinned } : e));
		return { ok: true, store: { ...base, entries }, entry: entries.find(e => e.id === existing.id), deduped: true };
	}
	const entry = {
		id: makeId(`${clean}:${now}`),
		text: clean,
		type: MEMORY_TYPES.includes(type) ? type : "user",
		source: source === "auto" ? "auto" : "explicit",
		pinned: pinned === true,
		created: now,
		updated: now,
		hits: 0,
	};
	return { ok: true, store: { ...base, entries: fitEntries([...base.entries, entry]) }, entry };
}

/** 分词：拉丁词 + 中文二元组。无嵌入模型时的关键词召回，够 Siri 场景用。 */
export function tokenize(text) {
	const lower = String(text ?? "").toLowerCase();
	const tokens = new Set(lower.match(/[a-z0-9][a-z0-9_-]*/g) ?? []);
	for (const run of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
		if (run.length === 1) tokens.add(run);
		for (let i = 0; i + 1 < run.length; i++) tokens.add(run.slice(i, i + 2));
	}
	return tokens;
}

function scoreEntry(entry, queryTokens, queryText) {
	if (queryTokens.size === 0) return 0;
	const entryTokens = tokenize(entry.text);
	let score = 0;
	for (const token of queryTokens) if (entryTokens.has(token)) score += token.length > 1 ? 2 : 1;
	if (queryText && entry.text.includes(queryText)) score += 10;
	if (entry.pinned) score += 1;
	return score;
}

/**
 * 按问题召回相关条目：pinned 的（常驻偏好类）优先带上，其余按关键词分。
 * 返回新 store（hits 已累加，调用方决定是否落盘）与召回列表。
 */
export function recallMemory(store, query, { maxEntries = MEMORY_LIMITS.maxRecallEntries, maxChars = MEMORY_LIMITS.maxRecallChars } = {}) {
	const base = normalizeStore(store);
	const queryTokens = tokenize(query);
	const scored = base.entries
		.map(entry => ({ entry, score: scoreEntry(entry, queryTokens, normalizeText(query)) }))
		.filter(({ entry, score }) => entry.pinned || score > 0)
		.sort((a, b) => b.score - a.score || b.entry.updated - a.entry.updated);
	const recalled = [];
	let chars = 0;
	for (const { entry } of scored) {
		if (recalled.length >= maxEntries || chars + entry.text.length > maxChars) continue;
		recalled.push(entry);
		chars += entry.text.length;
	}
	const hitIds = new Set(recalled.map(e => e.id));
	const entries = base.entries.map(e => (hitIds.has(e.id) ? { ...e, hits: e.hits + 1 } : e));
	return { store: { ...base, entries }, recalled };
}

/**
 * 拼进 system prompt 的记忆段。没有记忆时返回空串，调用方原样用原提示词。
 * 明确告诉模型：这是用户事实、冲突时以更新的为准、没问到不要主动念。
 */
export function buildMemoryPrompt(store, query) {
	const { recalled } = recallMemory(store, query);
	const summary = normalizeStore(store).summary;
	if (!summary && recalled.length === 0) return "";
	const lines = ["以下是关于用户的长期记忆（用户明确要求记住或经确认的事实）。回答时自然地用上，不要逐条复述；与用户当前说法冲突时以当前说法为准。"];
	if (summary) lines.push(`记忆摘要：${summary}`);
	for (const entry of recalled) lines.push(`- ${entry.text}`);
	return lines.join("\n");
}

/**
 * 识别显式记忆指令（语音转写容错：去标点、认常见说法）。
 * 返回 { type:"remember", text } | { type:"forget", query } | { type:"list" } | null。
 * 只认整句就是指令的说法，避免把正常提问误吞。
 */
export function parseMemoryCommand(rawText) {
	const text = normalizeText(rawText).replace(/^(\u563f\s*)?(siri|\u5343\u95ee)[\uff0c,\u3001\s]*/i, "");
	if (/^(\u4f60)?(\u8fd8)?\u8bb0\u5f97(\u6211)?(\u4ec0\u4e48|\u54ea\u4e9b|\u5565)(\u5417)?$/.test(text) || /^(\u5217\u51fa|\u770b\u770b|\u67e5\u770b)(\u6211\u7684)?\u8bb0\u5fc6$/.test(text)) return { type: "list" };
	const remember = /^(\u8bf7)?(\u5e2e\u6211)?(\u8bb0\u4f4f|\u8bb0\u4e00\u4e0b|\u8bb0\u4e0b\u6765|\u8bb0\u7740)[\uff0c,\uff1a:\s]*(.+)$/.exec(text);
	// 「记住这个单词怎么读」是提问不是指令，别吞
	if (remember && !/\u600e\u4e48(\u8bfb|\u5199|\u8bf4|\u505a|\u62fc)|\u662f\u4ec0\u4e48\u610f\u601d/.test(remember[4])) return { type: "remember", text: normalizeText(remember[4]) };
	const forget = /^(\u8bf7)?(\u5e2e\u6211)?(\u5fd8\u6389|\u5fd8\u8bb0|\u5220\u6389|\u5220\u9664)(\u5173\u4e8e)?(.+?)(\u7684\u8bb0\u5fc6|\u8fd9\u6761\u8bb0\u5fc6|\u8fd9\u4ef6\u4e8b)?$/.exec(text);
	if (forget && forget[5]) return { type: "forget", query: normalizeText(forget[5]) };
	return null;
}

/**
 * 按描述忘掉一条：只删最匹配且明显胜出的一条；分不清时返回候选让用户选，不乱删。
 * 返回 { ok, store, removed?, candidates? }。
 */
export function forgetMemory(store, query) {
	const base = normalizeStore(store);
	const queryTokens = tokenize(query);
	const scored = base.entries
		.map(entry => ({ entry, score: scoreEntry(entry, queryTokens, normalizeText(query)) }))
		.filter(({ score }) => score > 0)
		.sort((a, b) => b.score - a.score);
	if (scored.length === 0) return { ok: false, store: base, candidates: [] };
	const [best, second] = scored;
	if (second && second.score >= best.score) return { ok: false, store: base, candidates: scored.slice(0, 3).map(s => s.entry) };
	return { ok: true, store: { ...base, entries: base.entries.filter(e => e.id !== best.entry.id) }, removed: best.entry };
}

/** 面板用：按 id 删除、清空、整批清 auto。 */
export function deleteMemory(store, id) {
	const base = normalizeStore(store);
	return { ...base, entries: base.entries.filter(e => e.id !== id) };
}
export const clearAutoMemory = store => {
	const base = normalizeStore(store);
	return { ...base, entries: base.entries.filter(e => e.source !== "auto") };
};
export const clearAllMemory = () => emptyStore();

/**
 * 自动提炼（默认关）：回答后多发一次小请求，让模型只输出 JSON 数组。
 * 这里只负责拼提示词和解析结果；发请求、超时、成本由调用方控制。
 * 解析出的条目一律 source=auto，且过一遍秘密过滤。
 */
export function buildExtractionPrompt(userText, assistantText) {
	return [
		"从下面这轮对话里提取值得长期记住的用户事实（偏好、身份、计划、纠正）。",
		"只输出 JSON 数组，每项 {\"text\":\"一句话事实\",\"type\":\"user|feedback|project|reference\"}；没有就输出 []。",
		"不要提取密钥、密码、证件号、银行卡号；不要提取一次性的问题本身。",
		`用户：${String(userText).slice(0, 1000)}`,
		`助手：${String(assistantText).slice(0, 1000)}`,
	].join("\n");
}

export function parseExtraction(replyText) {
	try {
		const match = /\[[\s\S]*\]/.exec(String(replyText ?? ""));
		if (!match) return [];
		const parsed = JSON.parse(match[0]);
		if (!Array.isArray(parsed)) return [];
		return parsed
			.filter(item => item && typeof item.text === "string" && item.text.trim() && !looksSecret(item.text))
			.slice(0, 3)
			.map(item => ({ text: normalizeText(item.text).slice(0, MEMORY_LIMITS.maxEntryChars), type: MEMORY_TYPES.includes(item.type) ? item.type : "user", source: "auto" }));
	} catch {
		return [];
	}
}
