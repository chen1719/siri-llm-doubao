import { base64ToBytes, describeImage, randomHex } from "./bytes.mjs";
import { Storage, fetch as platformFetch } from "./deps.mjs";
import { headerOf } from "./headers.mjs";
import { log } from "./log.mjs";

/**
 * 豆包（消费级对话 + 豆包工作模式）供应商。
 *
 * 这不是官方 API：复用用户自己在豆包网页版登录后的 Cookie，走网页版同一套
 * /chat/completion 接口。好处是回答、联网搜索引用、原生记忆都由豆包服务端
 * 持有，历史会落进豆包 App；代价是接口无公开文档、随时可能变，Cookie 过期
 * 要重新粘贴，请求太密可能触发人工验证。
 *
 * 协议事实参考了 MIT 许可的 magpie-doubao-work-auth 插件（miaocell）与
 * Doubao2api 项目的公开实现，代码为本项目独立重写（见 NOTICE）。
 *
 * 凭证只存 SiriLLMAuth 一个存储键，不进模块参数、不进设置、不进日志；
 * 面板只能看到掩码。会话状态（conversation_id 等）存 SiriLLMDoubaoState，
 * 与凭证分开，清除凭证时一并清掉。
 */

export const AUTH_KEY = "SiriLLMAuth";
export const DOUBAO_STATE_KEY = "SiriLLMDoubaoState";
/** 手机登录捕获窗：{ until, pairs, capturedAt, done }。候选 Cookie 只存这里，验过身份才进 SiriLLMAuth */
export const CAPTURE_KEY = "SiriLLMCapture";
/** 捕获窗时长：够用户切 Safari 登录一遍，又不长期敞着 */
export const CAPTURE_WINDOW_MS = 10 * 60 * 1000;

const BASE = "https://www.doubao.com";
const FALLBACK_BOT = "7338286299411103781";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36";
/** 身份/启动信息缓存多久（毫秒）：省得每问一句都多打两个接口，也少触发风控 */
const SESSION_TTL_MS = 30 * 60 * 1000;
/** 触发人工验证后的本地冷却：冷却期内直接提示，不再打上游（越试封得越久） */
const CHALLENGE_COOLDOWN_MS = 5 * 60 * 1000;
/** 固定对话轮换：超过轮数或天数就新开一条，旧对话留在豆包里不删 */
const ROTATE_TURNS = 200;
const ROTATE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CITATIONS = 3;

/** 消费级模型：fast=快速（不思考），expert=专家档 */
export const DOUBAO_MODELS = {
	fast: { key: "0", reasoning: 3, label: "豆包快速" },
	expert: { key: "3", reasoning: 4, label: "豆包专家" },
};

/** 豆包错误。kind 决定给用户看的说法，message 已经是可以直接显示的中文 */
export class DoubaoError extends Error {
	constructor(kind, message, status) {
		super(message);
		this.name = "DoubaoError";
		this.kind = kind;
		this.status = status;
	}
}

const uuid = () => `${randomHex(8)}-${randomHex(4)}-4${randomHex(3)}-${"89ab"[Math.floor(Math.random() * 4)]}${randomHex(3)}-${randomHex(12)}`;

// ---------- Cookie 解析与凭证存储 ----------

/**
 * 解析用户粘贴的 Cookie：接受 "a=b; c=d"、带 "Cookie:" 前缀、或每行一对。
 * 只保留 name=value 形状的项，去掉 Path/Domain/Expires 等属性项。
 * @param {unknown} raw 粘贴内容
 * @returns {{cookie:string,pairs:Record<string,string>}|null} 整理后的 Cookie；没有 sessionid 时返回 null
 */
export function parseCookieInput(raw) {
	const text = String(raw ?? "").replace(/^\s*cookie\s*:/i, "").trim();
	if (!text) return null;
	const pairs = {};
	for (const part of text.split(/[;\n]/)) {
		const index = part.indexOf("=");
		if (index <= 0) continue;
		const name = part.slice(0, index).trim();
		const value = part.slice(index + 1).trim().replace(/^"|"$/g, "");
		if (!/^[A-Za-z0-9_.-]+$/.test(name) || !value) continue;
		if (/^(path|domain|expires|max-age|samesite|secure|httponly)$/i.test(name)) continue;
		pairs[name] = value;
	}
	if (!pairs.sessionid && !pairs.sessionid_ss) return null;
	return { cookie: Object.entries(pairs).map(([name, value]) => `${name}=${value}`).join("; "), pairs };
}

/** 掩码：只露项数和 sessionid 末 4 位，够用户确认「存的是哪一份」 */
export function maskCookie(pairs) {
	const session = pairs?.sessionid || pairs?.sessionid_ss || "";
	const count = pairs ? Object.keys(pairs).length : 0;
	return session.length > 8 ? `已保存 ${count} 项（sessionid …${session.slice(-4)}）` : `已保存 ${count} 项`;
}

const defaultStorage = {
	get: key => Storage.getItem(key),
	set: (key, value) => Storage.setItem(key, value),
	remove: key => Storage.removeItem(key),
};

/** 读凭证。返回 { cookie, pairs, nickname, savedAt } 或 null。调用方不得把 cookie 写进日志/响应 */
export function readAuth(storage = defaultStorage) {
	const saved = storage.get(AUTH_KEY);
	if (!saved || typeof saved !== "object" || typeof saved.cookie !== "string") return null;
	const parsed = parseCookieInput(saved.cookie);
	if (!parsed) return null;
	return { cookie: parsed.cookie, pairs: parsed.pairs, nickname: typeof saved.nickname === "string" ? saved.nickname : "", savedAt: saved.savedAt ?? 0 };
}

/** 保存凭证，并清掉旧的会话状态（换账号后旧 conversation_id 不能再用） */
export function saveAuth(cookie, nickname = "", storage = defaultStorage, now = Date.now()) {
	storage.set(AUTH_KEY, { cookie, nickname, savedAt: now });
	storage.remove(DOUBAO_STATE_KEY);
}

/** 一键清除凭证与会话状态 */
export function clearAuth(storage = defaultStorage) {
	storage.remove(AUTH_KEY);
	storage.remove(DOUBAO_STATE_KEY);
}

function readState(storage = defaultStorage) {
	const saved = storage.get(DOUBAO_STATE_KEY);
	return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
}

function writeState(patch, storage = defaultStorage) {
	storage.set(DOUBAO_STATE_KEY, { ...readState(storage), ...patch });
}

/** 面板看的状态：只有掩码、昵称、固定对话概况，永远不含 Cookie 本身 */
export function authStatus(storage = defaultStorage, now = Date.now()) {
	const auth = readAuth(storage);
	const state = readState(storage);
	const conversation = mode => {
		const item = state.conversations?.[mode];
		return item?.id ? { turns: item.turns ?? 0, createdAt: item.createdAt ?? 0, tail: String(item.id).slice(-6) } : null;
	};
	return {
		saved: Boolean(auth),
		hint: auth ? maskCookie(auth.pairs) : "",
		nickname: auth?.nickname ?? "",
		savedAt: auth?.savedAt ?? 0,
		consumer: conversation("consumer"),
		work: conversation("work"),
		cooldownUntil: state.cooldownUntil > now ? state.cooldownUntil : 0,
		capture: captureStatus(storage, now),
	};
}

/** 把刚验证过的会话信息写进缓存，省得第一次提问再打身份/启动接口 */
export function cacheSession(session, storage = defaultStorage) {
	if (session) writeState({ session }, storage);
}

/** 面板「新对话」：只清固定对话记录，旧对话留在豆包里不删 */
export function resetConversation(mode = "consumer", storage = defaultStorage) {
	const state = readState(storage);
	const conversations = { ...(state.conversations ?? {}) };
	delete conversations[mode];
	writeState({ conversations }, storage);
}

// ---------- 手机登录捕获（Safari 登录豆包，脚本在窗内抓 Cookie 头） ----------

/**
 * 开捕获窗：10 分钟内，www.doubao.com 请求头里的 Cookie 会被合并存为候选。
 * 旧候选一并清掉，避免拿上一轮的残留冒充这次登录。
 */
export function startCapture(storage = defaultStorage, now = Date.now()) {
	const capture = { until: now + CAPTURE_WINDOW_MS, pairs: {}, capturedAt: 0, done: false };
	storage.set(CAPTURE_KEY, capture);
	return captureStatus(storage, now);
}

/** 关捕获窗并清候选（取消、验证成功、验证失败都走这里，候选不留） */
export function stopCapture(storage = defaultStorage) {
	storage.remove(CAPTURE_KEY);
}

/** 面板看的捕获状态：只有开关、剩余时间、是否已抓到 sessionid，永远不含 Cookie 值 */
export function captureStatus(storage = defaultStorage, now = Date.now()) {
	const capture = storage.get(CAPTURE_KEY);
	if (!capture || typeof capture !== "object") return { open: false, until: 0, captured: false, hint: "" };
	const pairs = capture.pairs && typeof capture.pairs === "object" ? capture.pairs : {};
	return {
		open: capture.until > now && !capture.done,
		until: capture.until ?? 0,
		captured: Boolean(pairs.sessionid || pairs.sessionid_ss),
		hint: pairs.sessionid || pairs.sessionid_ss ? maskCookie(pairs) : "",
	};
}

/**
 * 捕获钩子收到一个豆包请求时调用：窗关着/过期/已完成就什么都不做；
 * 窗内把 Cookie 头的键值合并进候选（后来的覆盖先前的，登录后的新 sessionid 胜出）。
 * 只认 www.doubao.com，只存键值对，日志不打印任何值。
 * @returns {{captured:boolean,first:boolean}} captured=候选已有 sessionid；first=这次是第一次抓到（用来弹通知）
 */
export function captureCookie({ url = "", cookieHeader = "" } = {}, storage = defaultStorage, now = Date.now()) {
	const capture = storage.get(CAPTURE_KEY);
	if (!capture || typeof capture !== "object" || capture.done || !(capture.until > now)) return { captured: false, first: false };
	if (!/^https:\/\/www\.doubao\.com(?:[/:?#]|$)/i.test(url)) return { captured: false, first: false };
	const pairs = { ...(capture.pairs ?? {}) };
	const hadSession = Boolean(pairs.sessionid || pairs.sessionid_ss);
	for (const part of String(cookieHeader).split(";")) {
		const index = part.indexOf("=");
		if (index <= 0) continue;
		const name = part.slice(0, index).trim();
		const value = part.slice(index + 1).trim().replace(/^"|"$/g, "");
		if (!/^[A-Za-z0-9_.-]+$/.test(name) || !value) continue;
		if (/^(path|domain|expires|max-age|samesite|secure|httponly)$/i.test(name)) continue;
		pairs[name] = value;
	}
	const captured = Boolean(pairs.sessionid || pairs.sessionid_ss);
	storage.set(CAPTURE_KEY, { ...capture, pairs, capturedAt: captured ? now : capture.capturedAt ?? 0 });
	return { captured, first: captured && !hadSession };
}

/** 取候选 Cookie（面板点「检查登录」时验身份用）。没有 sessionid 返回 null */
export function captureCandidate(storage = defaultStorage) {
	const capture = storage.get(CAPTURE_KEY);
	const pairs = capture?.pairs && typeof capture.pairs === "object" ? capture.pairs : null;
	if (!pairs?.sessionid && !pairs?.sessionid_ss) return null;
	return Object.entries(pairs).map(([name, value]) => `${name}=${value}`).join("; ");
}

// ---------- 错误分类 ----------

const CODE_KIND = {
	13: "expired",
	710012000: "expired",
	710012001: "expired",
	710022004: "challenge",
	710012004: "rate",
	710010202: "param",
	710020202: "param",
};

const KIND_TEXT = {
	missing: "还没登录豆包。\n处理：打开设置面板（iOS 设置 > 千问 > 反馈与申诉），在「模型」页选豆包，点「手机登录」，去 Safari 登录豆包网页版再回来检查。",
	expired: "豆包登录已失效，Cookie 过期或被顶下线了。\n处理：到设置面板点「手机登录」，在 Safari 重新登录豆包网页版。",
	challenge: "豆包要求人工验证（风控拦截），先别连着重试，越试恢复越慢。\n处理：打开豆包网页版或 App 手动发一句话，过掉验证后再用 Siri。\n脚本已暂停 5 分钟，期间不会再打豆包。",
	rate: "豆包限流了（429）。\n处理：等几分钟再问；如果一直这样，检查 Shadowrocket 当前节点的出口位置是不是和平时登录地差太远。",
	param: "豆包拒绝了请求参数，可能是固定对话失效或接口变了。\n处理：到设置面板点「新对话」再试；还不行就是接口变动，需要更新脚本。",
	incomplete: "豆包的回答没传完就断了。\n处理：再问一次；反复出现说明接口可能变了。",
	empty: "豆包没有返回正文。\n处理：再问一次，或换个问法。",
	network: "连不上豆包。\n处理：检查 Shadowrocket 是否开启、节点是否正常。",
};

function readDecision(payload) {
	const raw = payload?.extra?.decision ?? payload?.decision;
	if (typeof raw === "string") {
		try {
			return JSON.parse(raw);
		} catch {
			return undefined;
		}
	}
	return raw && typeof raw === "object" ? raw : undefined;
}

/**
 * 把上游错误信封/HTTP 状态翻译成 DoubaoError。两种信封都认：
 * {error_code,error_msg} 与 passport 的 {data:{error_code,description}}。
 */
export function classifyError(payload, status) {
	const inner = payload?.data && typeof payload.data === "object" ? payload.data : undefined;
	const code = Number(payload?.error?.code ?? payload?.error_code ?? payload?.code ?? inner?.error_code ?? inner?.code ?? 0);
	let kind = CODE_KIND[code];
	// 710012004 平时是限流，带 decision 才是要人工验证的风控
	if (code === 710012004 && readDecision(payload)) kind = "challenge";
	if (!kind && status === 429) kind = readDecision(payload) ? "challenge" : "rate";
	if (!kind && (status === 401 || status === 403)) kind = "expired";
	if (!kind) kind = "upstream";
	const upstream = String(payload?.error?.message ?? payload?.error_msg ?? inner?.description ?? payload?.message ?? payload?.msg ?? "").slice(0, 200);
	const base = KIND_TEXT[kind] ?? `豆包返回了错误${code ? `（${code}）` : status ? `（HTTP ${status}）` : ""}。`;
	return new DoubaoError(kind, upstream && kind === "upstream" ? `${base}\n上游说明：${upstream}` : base, status);
}

// ---------- SSE 解析 ----------

function blocksOf(holder) {
	if (!holder || typeof holder !== "object") return [];
	if (Array.isArray(holder.content_block)) return holder.content_block;
	const raw = holder.content;
	if (Array.isArray(raw)) return raw;
	if (raw && typeof raw === "object") return Array.isArray(raw.content_block) ? raw.content_block : [];
	if (typeof raw === "string") {
		const text = raw.trim();
		if (text.startsWith("[")) {
			try {
				const parsed = JSON.parse(text);
				if (Array.isArray(parsed)) return parsed;
			} catch {
				// 不是块数组，按纯文本处理
			}
		}
		if (text) return [{ block_type: 10000, content: { text_block: { text: raw } } }];
	}
	return [];
}

const CITATION_KEY = /search|reference|sqrb|citation|source|web_result/i;

/** 从未知形状的搜索/引用块里尽力捞来源：只认带 url 且上下文像搜索结果的对象，捞不到就不编 */
function collectCitations(node, inSearch, out, seen, depth = 0) {
	if (!node || typeof node !== "object" || depth > 8 || out.length >= MAX_CITATIONS) return;
	if (Array.isArray(node)) {
		for (const item of node) collectCitations(item, inSearch, out, seen, depth + 1);
		return;
	}
	const url = node.url ?? node.link ?? node.href;
	if (inSearch && typeof url === "string" && /^https?:\/\//.test(url) && !seen.has(url)) {
		seen.add(url);
		const title = String(node.title ?? node.name ?? node.source_name ?? node.site_name ?? "").trim().slice(0, 40);
		let domain = String(node.domain ?? node.source_name ?? node.site_name ?? node.source ?? node.site ?? "").trim();
		if (!domain) {
			try {
				domain = new URL(url).hostname.replace(/^www\./, "");
			} catch {
				domain = "";
			}
		}
		out.push({ title, domain, url });
		if (out.length >= MAX_CITATIONS) return;
	}
	for (const [key, value] of Object.entries(node)) {
		collectCitations(value, inSearch || CITATION_KEY.test(key), out, seen, depth + 1);
		if (out.length >= MAX_CITATIONS) return;
	}
}

/**
 * 解析豆包 SSE 全文（脚本环境拿不到流式读取，等全文到齐再解）。
 * 正文按 block 维护补丁语义：patch_type 1 追加、2 替换、3 删除；
 * 思考块（10040 及其子块）不进正文；搜索引用块捞出来拼在文末。
 * @param {string} raw SSE 文本
 * @returns {{text:string,citations:object[],conversationId:string,sectionId:string,lastMessageIndex:number}}
 * @throws {DoubaoError} 流内报错、没正常结束、没有正文时
 */
export function parseSse(raw) {
	const blocks = new Map();
	const citations = [];
	const seenUrls = new Set();
	let finished = false;
	let conversationId = "";
	let sectionId = "";
	let lastMessageIndex = 0;
	let lastChunk = null;

	const apply = (messageId, updates, operation = 2) => {
		for (const block of updates ?? []) {
			if (!block || typeof block !== "object") continue;
			const blockId = block.block_id || `anon-${blocks.size}`;
			const key = `${messageId}:${blockId}`;
			const type = block.patch_type ?? operation;
			if (type === 3 || block.is_deleted) {
				blocks.delete(key);
				continue;
			}
			const prior = blocks.get(key);
			const current = { ...prior, ...block, text: prior?.text ?? "" };
			blocks.set(key, current);
			// 非正文/思考/附件块：可能是搜索引用，捞来源
			if (![10000, 10040, 10052].includes(current.block_type)) collectCitations(block, true, citations, seenUrls);
			const text = block.content?.text_block?.text;
			if (typeof text === "string") current.text = type === 1 ? current.text + text : text;
		}
	};

	for (const chunk of String(raw ?? "").split(/\r\n\r\n|\r\r|\n\n/)) {
		let event = "message";
		const dataLines = [];
		for (const line of chunk.split(/\r\n|\r|\n/)) {
			if (line.startsWith("event:")) event = line.slice(6).trim();
			else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
		}
		if (!dataLines.length) continue;
		let data;
		try {
			data = JSON.parse(dataLines.join("\n"));
		} catch {
			continue;
		}
		if (event === "STREAM_ERROR" || data.error_code || data.error_details?.has_error) {
			throw classifyError({ ...data, error_msg: data.error_msg || data.error_details?.error_message });
		}
		if (event === "SSE_ACK") {
			conversationId = data.ack_client_meta?.conversation_id || conversationId;
			sectionId = data.ack_client_meta?.section_id || sectionId;
		} else if (event === "SSE_REPLY_END") {
			if (data.end_type === 3) finished = true;
		} else if (event === "FULL_MSG_NOTIFY" && data.message?.user_type === 2) {
			apply(data.message.message_id ?? "full", blocksOf(data.message));
		} else if (event === "STREAM_MSG_NOTIFY") {
			const meta = data.meta ?? {};
			conversationId = meta.conversation_id || conversationId;
			sectionId = meta.section_id || sectionId;
			if (Number(meta.index_in_conv) > lastMessageIndex) lastMessageIndex = Number(meta.index_in_conv);
			apply(meta.message_id ?? "stream", blocksOf(data.content));
			collectCitations(data.content, false, citations, seenUrls);
		} else if (event === "STREAM_CHUNK") {
			for (const patch of data.patch_op ?? []) {
				if (patch.patch_object !== 1) continue;
				apply(data.message_id ?? "chunk", patch.patch_value?.content_block, patch.patch_type);
				const list = patch.patch_value?.content_block;
				if (list?.length === 1) lastChunk = { message: data.message_id ?? "chunk", block: list[0] };
			}
		} else if (event === "CHUNK_DELTA") {
			if (lastChunk?.block) apply(lastChunk.message, [{ ...lastChunk.block, patch_type: 1, content: { text_block: data } }], 1);
		}
	}

	if (!finished) throw new DoubaoError("incomplete", KIND_TEXT.incomplete);
	// 沿 parent 链剔掉思考块的子块，只留正文，按出现顺序拼
	const parts = [];
	for (const [key, block] of blocks) {
		if (!block.text) continue;
		let reasoning = block.block_type === 10040;
		let parent = block;
		const seen = new Set();
		while (!reasoning && parent.parent_id && !seen.has(parent.parent_id)) {
			seen.add(parent.parent_id);
			parent = blocks.get(`${key.split(":")[0]}:${parent.parent_id}`);
			if (!parent) break;
			reasoning = parent.block_type === 10040;
		}
		if (!reasoning) parts.push(block.text);
	}
	const text = parts.join("").trim();
	if (!text) throw new DoubaoError("empty", KIND_TEXT.empty);
	return { text, citations, conversationId, sectionId, lastMessageIndex };
}

/** 正文 + 引用拼回给 Siri 的样子：来源最多 3 条，一条一行 */
export function withCitations(text, citations) {
	if (!citations?.length) return text;
	const lines = citations.map((item, index) => {
		const label = [item.title, item.domain && item.domain !== item.title ? `（${item.domain}）` : ""].join("");
		return `${index + 1}. ${label || item.domain || item.url}`;
	});
	return `${text}\n\n来源：\n${lines.join("\n")}`;
}

// ---------- 请求拼装 ----------

function buildUrl(path, session, extra = {}) {
	const params = {
		aid: "497858",
		real_aid: "497858",
		device_platform: "web",
		doubao_device_platform: "web",
		version_code: "20800",
		language: "zh",
		samantha_web: "1",
		"use-olympus-account": "1",
		pkg_type: "release_version",
		web_platform: "browser",
		...(session?.webId ? { web_id: session.webId, device_id: session.webId, tea_uuid: session.webId } : {}),
		...(session?.fingerprint ? { fp: session.fingerprint } : {}),
		...(session?.ttwid ? { ttwid: session.ttwid } : {}),
		tz_name: "Asia/Shanghai",
		...extra,
	};
	const query = Object.entries(params).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
	return `${BASE}${path}?${query}`;
}

const headersFor = auth => ({
	"Content-Type": "application/json",
	"Agw-Js-Conv": "str",
	Origin: BASE,
	Referer: `${BASE}/chat`,
	"User-Agent": UA,
	Accept: "text/event-stream, application/json",
	"Accept-Language": "zh-CN,zh;q=0.9",
	Cookie: auth.cookie,
});

/**
 * 拼 /chat/completion 请求体。
 * 消费级：agent_mode=2、conversation_mode=1；工作模式：agent_mode=1、
 * conversation_mode=2、mode_id=3（同 Cookie，只换模式参数）。
 * 复用固定对话时只带这一句新话，历史由服务端持有。
 */
export function buildChatBody({ text, attachments = [], conversation = null, mode = "consumer", modelKey = "0", reasoning = 3, botId = FALLBACK_BOT, now = Date.now(), localMessageId = "" }) {
	const work = mode === "work";
	const localConversationId = `local_${uuid().replaceAll("-", "")}`;
	const blocks = [];
	if (attachments.length) {
		blocks.push({
			block_type: 10052,
			block_id: uuid(),
			parent_id: "",
			content: { attachment_block: { attachments }, pc_event_block: "" },
			meta_info: [],
			extra_info: {},
			append_fields: [],
			is_finish: true,
			patch_type: 2,
		});
	}
	blocks.push({
		block_type: 10000,
		block_id: uuid(),
		parent_id: "",
		content: { text_block: { text: text || "请只根据这张图片的内容简要说明，不要联网搜索。", icon_url: "", icon_url_dark: "", summary: "" }, pc_event_block: "" },
		meta_info: [],
		extra_info: {},
		append_fields: [],
	});
	return {
		client_meta: {
			bot_id: botId,
			conversation_id: conversation?.id ?? "",
			local_conversation_id: localConversationId,
			last_section_id: conversation?.sectionId ?? "",
			last_message_index: conversation?.lastMessageIndex ?? 0,
			local_permissions: [],
		},
		messages: [{ local_message_id: localMessageId || uuid(), message_status: 0, content_block: blocks }],
		option: {
			need_create_conversation: !conversation?.id,
			send_message_scene: "",
			create_time_ms: now,
			unique_key: work ? uuid() : localConversationId,
			agent_mode: work ? 1 : 2,
			need_deep_think: 0,
			conversation_mode: work ? 2 : 1,
			conversation_init_option: { need_ack_conversation: true },
			conversation_init_ext: { model_item_key: modelKey, mode_id: work ? "3" : "", reasoning_effort: String(reasoning) },
			model_config: { model_item_key: modelKey, model_extra_params: {}, reasoning_effort: reasoning },
			aggregate_params: {
				conversation_mode: work ? "2" : "1",
				mode_id: work ? "3" : "",
				model_item_key: modelKey,
				agent_mode: work ? "1" : "2",
				reasoning_effort: String(reasoning),
				provider_id: "",
			},
			sse_recv_event_options: { support_chunk_delta: true },
			support_lazy_fetch_stream: !work,
			recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(now / 1000), append_sse_event_scene: 0 },
			message_from: 0,
			scene_type: 0,
			collect_id: "",
			is_audio: false,
			answer_with_suggest: false,
			tts_switch: false,
			click_clear_context: false,
			from_suggest: false,
			is_regen: false,
			is_replace: false,
			disable_sse_cache: false,
			select_text_action: "",
			start_seq: 0,
			regen_query_id: [],
			edit_query_id: [],
			regen_instruction: "",
			is_ai_playground: false,
			is_old_user: !work,
			message_storage_type: 0,
			related_deleted_message_ids: {},
			connector_info_list: [],
		},
		chat_ability: {},
		user_context: [],
		ext: { is_finish: "1", agent_mode: work ? "1" : "2", use_deep_think: "0" },
	};
}

// ---------- 图片上传（ImageX，纯 JS 签名） ----------

const SHA_K = [
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/** 纯 JS SHA-256（脚本引擎没有 node:crypto）。输入 Uint8Array，输出 Uint8Array(32) */
export function sha256(bytes) {
	const rotr = (x, n) => (x >>> n) | (x << (32 - n));
	const hash = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
	const bitLength = bytes.length * 8;
	const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
	padded.set(bytes);
	padded[bytes.length] = 0x80;
	const view = new DataView(padded.buffer);
	view.setUint32(padded.length - 4, bitLength >>> 0);
	view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000));
	const w = new Uint32Array(64);
	for (let offset = 0; offset < padded.length; offset += 64) {
		for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4);
		for (let i = 16; i < 64; i++) {
			const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
			const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
		}
		let [a, b, c, d, e, f, g, h] = hash;
		for (let i = 0; i < 64; i++) {
			const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
			const ch = (e & f) ^ (~e & g);
			const temp1 = (h + s1 + ch + SHA_K[i] + w[i]) >>> 0;
			const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (s0 + maj) >>> 0;
			h = g; g = f; f = e; e = (d + temp1) >>> 0; d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
		}
		hash[0] = (hash[0] + a) >>> 0; hash[1] = (hash[1] + b) >>> 0; hash[2] = (hash[2] + c) >>> 0; hash[3] = (hash[3] + d) >>> 0;
		hash[4] = (hash[4] + e) >>> 0; hash[5] = (hash[5] + f) >>> 0; hash[6] = (hash[6] + g) >>> 0; hash[7] = (hash[7] + h) >>> 0;
	}
	const out = new Uint8Array(32);
	const outView = new DataView(out.buffer);
	hash.forEach((value, index) => outView.setUint32(index * 4, value));
	return out;
}

const utf8 = text => {
	const bytes = [];
	for (const ch of String(text)) {
		const code = ch.codePointAt(0);
		if (code < 0x80) bytes.push(code);
		else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
		else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
		else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
	}
	return new Uint8Array(bytes);
};

const toHex = bytes => [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");

function hmacSha256(key, message) {
	const keyBytes = key.length > 64 ? sha256(key) : key;
	const inner = new Uint8Array(64 + message.length);
	const outerPad = new Uint8Array(64);
	for (let i = 0; i < 64; i++) {
		inner[i] = (keyBytes[i] ?? 0) ^ 0x36;
		outerPad[i] = (keyBytes[i] ?? 0) ^ 0x5c;
	}
	inner.set(message, 64);
	const outer = new Uint8Array(64 + 32);
	outer.set(outerPad);
	outer.set(sha256(inner), 64);
	return sha256(outer);
}

/** CRC32（TOS 直传要带 Content-CRC32，十六进制小写 8 位） */
export function crc32Hex(bytes) {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
	}
	return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}

/** AWS S3 V4 签名（豆包 ImageX 用这套：region cn-north-1、service imagex、操作放 query；走豆包 /top/v1 代理时路径就是 /top/v1） */
export function signImagex({ accessKey, secretKey, sessionToken, method, host, path = "/", query, body = new Uint8Array(0), date = new Date() }) {
	const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
	const shortDate = amzDate.slice(0, 8);
	const payloadHash = toHex(sha256(body));
	const baseHeaders = { host, "x-amz-date": amzDate, ...(sessionToken ? { "x-amz-security-token": sessionToken } : {}) };
	const names = Object.keys(baseHeaders).sort();
	const canonicalQuery = Object.entries(query).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&");
	const canonicalRequest = [method.toUpperCase(), path, canonicalQuery, `${names.map(name => `${name}:${baseHeaders[name]}`).join("\n")}\n`, names.join(";"), payloadHash].join("\n");
	const scope = `${shortDate}/cn-north-1/imagex/aws4_request`;
	const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, toHex(sha256(utf8(canonicalRequest)))].join("\n");
	const kDate = hmacSha256(utf8(`AWS4${secretKey}`), utf8(shortDate));
	const kRegion = hmacSha256(kDate, utf8("cn-north-1"));
	const kService = hmacSha256(kRegion, utf8("imagex"));
	const kSigning = hmacSha256(kService, utf8("aws4_request"));
	const signature = toHex(hmacSha256(kSigning, utf8(stringToSign)));
	return {
		canonicalQuery,
		headers: {
			"x-amz-date": amzDate,
			"x-amz-content-sha256": payloadHash,
			...(sessionToken ? { "x-amz-security-token": sessionToken } : {}),
			Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
		},
	};
}

// ---------- 会话初始化与对话 ----------

async function requestJson(fetchFn, url, { method = "GET", headers, body, timeout, policy }) {
	let response;
	try {
		response = await fetchFn({ url, method, headers, ...(body !== undefined && { body }), timeout, ...(policy && { policy }) });
	} catch (error) {
		throw new DoubaoError("network", `${KIND_TEXT.network}\n细节：${String(error?.message ?? error).slice(0, 120)}`);
	}
	const text = typeof response.body === "string" ? response.body : "";
	let payload;
	try {
		payload = JSON.parse(text);
	} catch {
		payload = { message: text.slice(0, 300) };
	}
	if (response.status < 200 || response.status >= 300) throw classifyError(payload, response.status);
	const inner = payload?.data && typeof payload.data === "object" ? payload.data : undefined;
	if ((payload?.code !== undefined && payload.code !== 0) || payload?.message === "error" || inner?.error_code) {
		throw classifyError(inner?.error_code ? inner : payload, response.status);
	}
	return payload?.data ?? payload;
}

/**
 * 身份确认 + 启动信息（bot_id、web_id、ttwid），结果缓存 30 分钟。
 * 指纹只用 Cookie 里真实的 s_v_web_id，拿不到就不发，绝不伪造。
 */
export async function ensureSession(auth, { fetchFn = platformFetch, storage = defaultStorage, timeout = 30, policy, now = Date.now(), force = false } = {}) {
	const state = readState(storage);
	if (!force && state.session?.checkedAt && now - state.session.checkedAt < SESSION_TTL_MS) return state.session;
	const headers = headersFor(auth);
	const identity = await requestJson(fetchFn, buildUrl("/passport/account/info/v2/", null, { account_sdk_source: "web", sdk_version: "2.2.5" }), { headers, timeout, policy });
	const uid = String(identity?.user_id_str ?? identity?.user_id ?? "");
	if (!uid || uid === "0" || identity?.is_visitor_account) throw new DoubaoError("expired", KIND_TEXT.expired, 401);
	const launch = await requestJson(fetchFn, buildUrl("/alice/user/launch", null), { method: "POST", headers, body: "{}", timeout, policy });
	const bot = String(launch?.assistant_bot_id ?? "");
	const webId = String(launch?.config?.web_id ?? launch?.web_id ?? "");
	const session = {
		botId: /^[1-9]\d*$/.test(bot) ? bot : FALLBACK_BOT,
		webId: /^[1-9]\d*$/.test(webId) ? webId : "",
		ttwid: String(launch?.config?.ttwid ?? launch?.ttwid ?? auth.pairs.ttwid ?? ""),
		fingerprint: auth.pairs.s_v_web_id ?? "",
		uid,
		nickname: String(identity?.screen_name ?? identity?.name ?? ""),
		checkedAt: now,
	};
	writeState({ session }, storage);
	return session;
}

/** 面板保存 Cookie 前先验一次身份：过期就拒绝保存，网络问题则放行并标注未验证 */
export async function verifyCookie(cookie, { fetchFn = platformFetch, timeout = 20, policy } = {}) {
	const parsed = parseCookieInput(cookie);
	if (!parsed) throw new DoubaoError("missing", "这段内容里没有 sessionid，不像完整的豆包 Cookie。\n处理：优先用面板「手机登录」；粘贴的话要复制请求头里的整段 Cookie。");
	const auth = { cookie: parsed.cookie, pairs: parsed.pairs };
	const memory = { data: {}, get: key => memory.data[key], set: (key, value) => { memory.data[key] = value; }, remove: key => delete memory.data[key] };
	const session = await ensureSession(auth, { fetchFn, storage: memory, timeout, policy, force: true });
	return { cookie: parsed.cookie, pairs: parsed.pairs, nickname: session.nickname, session };
}

async function uploadImage(auth, session, bytes, { fetchFn, timeout, policy, botId = FALLBACK_BOT, localMessageId = "" }) {
	const info = describeImage(bytes);
	const identifier = uuid();
	const prepared = await requestJson(fetchFn, buildUrl("/alice/resource/prepare_upload", session), {
		method: "POST",
		headers: headersFor(auth),
		body: JSON.stringify({ tenant_id: "5", scene_id: "5", resource_type: 2 }),
		timeout,
		policy,
	});
	const token = prepared?.upload_auth_token;
	const serviceId = prepared?.service_id ?? "a9rns2rl98";
	if (!token?.access_key || !token?.secret_key) throw new DoubaoError("upstream", "豆包没有返回图片上传凭据，接口可能变了。");

	// Apply/Commit 走豆包自己的 /top/v1 代理（网页版同款），直连 ImageX 域名会被 PSM 条件挡下；
	// 签名里的 host/path 必须和实际请求一致，Cookie 也要带上，代理才认这是登录用户。
	const imagex = async (action, extraQuery, body, method) => {
		const query = { Action: action, Version: "2018-08-01", ...extraQuery };
		const { headers, canonicalQuery } = signImagex({ accessKey: token.access_key, secretKey: token.secret_key, sessionToken: token.session_token, method, host: "www.doubao.com", path: "/top/v1", query, body });
		let response;
		try {
			response = await fetchFn({ url: `${BASE}/top/v1?${canonicalQuery}`, method, headers: { ...headers, Cookie: auth.cookie, "User-Agent": UA, ...(method !== "GET" && { "Content-Type": "application/json" }) }, ...(method !== "GET" && { body: String.fromCharCode(...body) }), timeout, ...(policy && { policy }) });
		} catch (error) {
			throw new DoubaoError("network", `图片上传连不上：${String(error?.message ?? error).slice(0, 120)}`);
		}
		let payload;
		try {
			payload = JSON.parse(typeof response.body === "string" ? response.body : "");
		} catch {
			payload = undefined;
		}
		if (response.status < 200 || response.status >= 300 || payload?.ResponseMetadata?.Error || !payload?.Result) {
			throw new DoubaoError("upstream", `图片上传失败（${payload?.ResponseMetadata?.Error?.Code ?? response.status}）。`);
		}
		return payload.Result;
	};

	const applied = await imagex("ApplyImageUpload", { ServiceId: serviceId, NeedFallback: "true", FileSize: String(bytes.length), FileExtension: `.${info.ext}`, s: "jdnfglwfkl" }, new Uint8Array(0), "GET");
	const address = applied.UploadAddress;
	const store = address?.StoreInfos?.[0];
	const uploadHost = address?.UploadHosts?.[0];
	if (!store?.StoreUri || !store?.Auth || !uploadHost || !address?.SessionKey) throw new DoubaoError("upstream", "豆包没有返回图片上传地址，接口可能变了。");

	let put;
	try {
		put = await fetchFn({
			url: `https://${uploadHost}/upload/v1/${store.StoreUri}`,
			method: "POST",
			headers: {
				"Content-CRC32": crc32Hex(bytes),
				Authorization: store.Auth,
			},
			// 必须传 Uint8Array（TypedArray）：$httpClient 只认它作二进制 body，
			// 传 ArrayBuffer 会被当普通对象，图就成了空的——App 里空白、模型说没解析出来。
			body: bytes,
			timeout,
			...(policy && { policy }),
		});
	} catch (error) {
		throw new DoubaoError("network", `图片直传失败：${String(error?.message ?? error).slice(0, 120)}`);
	}
	// TOS 失败也回 HTTP 200，成败在 body 的 code 里（2000 才算传上），只看状态码会把空图当成功
	let putPayload;
	try {
		putPayload = JSON.parse(typeof put.body === "string" ? put.body : "");
	} catch {
		putPayload = undefined;
	}
	if (put.status < 200 || put.status >= 300 || (putPayload?.code !== undefined && putPayload.code !== 2000)) {
		throw new DoubaoError("upstream", `图片直传失败（${putPayload?.message ?? `HTTP ${put.status}`}）。`);
	}

	const commitBody = utf8(JSON.stringify({ SessionKey: address.SessionKey }));
	const committed = await imagex("CommitImageUpload", { ServiceId: serviceId }, commitBody, "POST");
	const result = committed?.Results?.[0];
	if (!result || (result.UriStatus !== undefined && result.UriStatus !== 2000)) {
		throw new DoubaoError("upstream", `图片上传没确认成功（UriStatus ${result?.UriStatus ?? "无"}）。`);
	}
	// 附件 uri 必须是 StoreUri（tos-cn-i-…/… 完整形式）；Commit 返回的 Uri 是短形式，拿它挂附件模型认不出
	const uri = store.StoreUri;
	const plugin = committed?.PluginResult?.[0];

	// 网页版传完图会先向服务端登记这张图（identifier 与消息附件块里必须一致、local_message_id 与消息一致），
	// 没登记的附件服务端可能不解析；同时换 CDN 地址填进 image_ori.url，留空的话豆包 App 里就是一块空白。
	// 两件事互不依赖，并行做，少等一轮往返——Siri 那边等太久会直接没反应。
	let cdnUrl = "";
	await Promise.all([
		(async () => {
			if (!localMessageId) return;
			try {
				await requestJson(fetchFn, buildUrl("/alice/message/pre_handle_v2_without_conv", session), {
					method: "POST",
					headers: headersFor(auth),
					body: JSON.stringify({
						uplink_entity: { entity_type: 2, entity_content: { image: { key: uri } }, identifier },
						bot_id: botId,
						local_message_id: localMessageId,
					}),
					timeout,
					policy,
				});
			} catch (error) {
				log.warn(`豆包图片登记失败，继续发送：${error?.message ?? error}`);
			}
		})(),
		(async () => {
			try {
				const fileUrl = await requestJson(fetchFn, buildUrl("/alice/message/get_file_url", session), {
					method: "POST",
					headers: headersFor(auth),
					body: JSON.stringify({ uris: [uri], type: "image", format: info.ext, expire_second: 3600 }),
					timeout,
					policy,
				});
				cdnUrl = String(fileUrl?.file_urls?.[0]?.main_url ?? "");
			} catch (error) {
				log.warn(`豆包图片 CDN 地址没换到，继续发送：${error?.message ?? error}`);
			}
		})(),
	]);

	return {
		type: 1,
		identifier,
		image: {
			name: `siri.${info.ext}`,
			uri,
			image_ori: { url: cdnUrl, width: plugin?.ImageWidth ?? info.width, height: plugin?.ImageHeight ?? info.height, format: String(plugin?.ImageFormat ?? info.ext).toLowerCase(), url_formats: {} },
		},
		parse_state: 0,
		review_state: 1,
		upload_status: 1,
		progress: 100,
		src: "",
	};
}

/**
 * 问豆包一句。固定对话模式（默认）只发新一句、服务端持历史，历史落豆包 App；
 * ephemeral 时开临时对话（面板测试、写作工具、视觉智能用，不污染固定对话）。
 * 图片上传失败不阻塞文字：有文字时降级为纯文字并在回答末尾注明；
 * 只有图片没有文字时直接报错，绝不让模型瞎编图片内容。
 * @returns {Promise<{text:string,citations:object[],conversationId:string}>}
 */
export async function chatDoubao(cfg, { text, images = [], ephemeral = false, timeout = cfg.timeout ?? 60, policy = cfg.policy } = {}, deps = {}) {
	const fetchFn = deps.fetchFn ?? platformFetch;
	const storage = deps.storage ?? defaultStorage;
	const now = deps.now ?? Date.now();
	const auth = readAuth(storage);
	if (!auth) throw new DoubaoError("missing", KIND_TEXT.missing);
	const state = readState(storage);
	if (state.cooldownUntil > now) {
		const minutes = Math.max(1, Math.ceil((state.cooldownUntil - now) / 60000));
		throw new DoubaoError("challenge", `豆包验证冷却中，还剩约 ${minutes} 分钟。\n处理：先去豆包网页版或 App 手动发一句话过验证，冷却结束后再用 Siri。`);
	}
	const mode = cfg.doubaoWorkMode ? "work" : "consumer";
	const model = mode === "work" ? { key: cfg.doubaoWorkModel || "9", reasoning: 3 } : (DOUBAO_MODELS[cfg.model] ?? DOUBAO_MODELS.fast);

	let session;
	try {
		session = await ensureSession(auth, { fetchFn, storage, timeout: Math.min(timeout, 30), policy, now });
	} catch (error) {
		if (error?.kind === "challenge") writeState({ cooldownUntil: now + CHALLENGE_COOLDOWN_MS }, storage);
		throw error;
	}

	const attachments = [];
	let imageNotice = "";
	// 图片登记和消息本体要用同一个 local_message_id，先定下来再上传
	const localMessageId = uuid();
	for (const image of images.slice(0, 1)) {
		try {
			const bytes = image.bytes ?? base64ToBytes(String(image.data ?? "").replace(/^data:[^,]+,/, ""));
			attachments.push(await uploadImage(auth, session, bytes, { fetchFn, timeout, policy, botId: session.botId, localMessageId }));
		} catch (error) {
			log.warn(`豆包图片上传失败：${error?.message ?? error}`);
			if (!text?.trim()) throw new DoubaoError("upstream", `截图没能上传到豆包，这次没法看图。\n原因：${error?.message ?? error}\n处理：再试一次，或先用文字描述问题。`);
			imageNotice = "\n\n（截图没能上传到豆包，这次只按文字回答。）";
		}
	}

	let conversation = null;
	if (!ephemeral) {
		const saved = state.conversations?.[mode];
		if (saved?.id && (saved.turns ?? 0) < ROTATE_TURNS && now - (saved.createdAt ?? now) < ROTATE_MS) conversation = saved;
	}
	const body = buildChatBody({ text: text?.trim() ?? "", attachments, conversation, mode, modelKey: model.key, reasoning: model.reasoning, botId: session.botId, now, localMessageId });

	let response;
	try {
		response = await fetchFn({ url: buildUrl("/chat/completion", session), method: "POST", headers: headersFor(auth), body: JSON.stringify(body), timeout, ...(policy && { policy }) });
	} catch (error) {
		throw new DoubaoError("network", `${KIND_TEXT.network}\n细节：${String(error?.message ?? error).slice(0, 120)}`);
	}
	const raw = typeof response.body === "string" ? response.body : "";
	const contentType = headerOf(response.headers, "content-type") ?? "";
	if (response.status < 200 || response.status >= 300 || !contentType.includes("text/event-stream")) {
		let payload;
		try {
			payload = JSON.parse(raw);
		} catch {
			payload = { message: raw.slice(0, 300) };
		}
		const error = classifyError(payload, response.status);
		if (error.kind === "challenge") writeState({ cooldownUntil: now + CHALLENGE_COOLDOWN_MS }, storage);
		if (error.kind === "expired") writeState({ session: undefined }, storage);
		throw error;
	}

	let parsed;
	try {
		parsed = parseSse(raw);
	} catch (error) {
		if (error?.kind === "challenge") writeState({ cooldownUntil: now + CHALLENGE_COOLDOWN_MS }, storage);
		throw error;
	}

	if (!ephemeral && parsed.conversationId) {
		const conversations = { ...(readState(storage).conversations ?? {}) };
		conversations[mode] = {
			id: parsed.conversationId,
			sectionId: parsed.sectionId || conversation?.sectionId || "",
			lastMessageIndex: parsed.lastMessageIndex || (conversation?.lastMessageIndex ?? 0) + 2,
			turns: (conversation?.turns ?? 0) + 1,
			createdAt: conversation?.createdAt ?? now,
			updatedAt: now,
		};
		writeState({ conversations }, storage);
	}
	return { text: withCitations(parsed.text, parsed.citations) + imageNotice, citations: parsed.citations, conversationId: parsed.conversationId };
}
