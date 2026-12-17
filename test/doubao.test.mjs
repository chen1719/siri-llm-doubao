import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import {
	AUTH_KEY,
	CAPTURE_KEY,
	captureCandidate,
	captureCookie,
	captureStatus,
	startCapture,
	stopCapture,
	authStatus,
	buildChatBody,
	chatDoubao,
	classifyError,
	clearAuth,
	crc32Hex,
	maskCookie,
	parseCookieInput,
	parseSse,
	resetConversation,
	saveAuth,
	sha256,
	signImagex,
	verifyCookie,
	withCitations,
} from "../src/doubao.mjs";

/** 内存存储，形状同 deps Storage 适配器 */
const memoryStorage = () => {
	const data = {};
	return { data, get: key => data[key], set: (key, value) => { data[key] = value; }, remove: key => delete data[key] };
};

const COOKIE = "sessionid=fake-session-1234; sessionid_ss=fake-session-1234; s_v_web_id=verify_fake_fp; ttwid=fake-ttwid";
const CFG = { provider: "doubao", model: "fast", timeout: 30, doubaoWorkMode: false, doubaoWorkModel: "9" };

const sse = events => events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");

const replySse = ({ conversationId = "conv-1", index = 2, text = "你好，这是豆包的回答。" } = {}) =>
	sse([
		["SSE_ACK", { ack_client_meta: { conversation_id: conversationId, section_id: "sec-1" } }],
		["STREAM_MSG_NOTIFY", { meta: { message_id: "m1", conversation_id: conversationId, section_id: "sec-1", index_in_conv: index }, content: { content_block: [{ block_id: "b1", block_type: 10000, content: { text_block: { text: "" } } }] } }],
		["STREAM_CHUNK", { message_id: "m1", patch_op: [{ patch_object: 1, patch_type: 1, patch_value: { content_block: [{ block_id: "b1", block_type: 10000, content: { text_block: { text } } }] } }] }],
		["SSE_REPLY_END", { end_type: 3 }],
	]);

/** 假豆包服务器：记录请求，按路径回固定响应 */
function fakeServer({ chat, identity, launch } = {}) {
	const calls = [];
	const fetchFn = async request => {
		calls.push(request);
		const url = request.url;
		const json = (body, status = 200) => ({ status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
		if (url.includes("/passport/account/info/v2/")) return identity ?? json({ code: 0, data: { user_id_str: "123456", screen_name: "测试用户" } });
		if (url.includes("/alice/user/launch")) return launch ?? json({ code: 0, data: { assistant_bot_id: "7338286299411103781", config: { web_id: "7654321", ttwid: "fake-ttwid" } } });
		if (url.includes("/chat/completion")) {
			if (typeof chat === "function") return chat(request, calls.filter(item => item.url.includes("/chat/completion")).length);
			return { status: 200, headers: { "content-type": "text/event-stream" }, body: chat ?? replySse() };
		}
		return json({ code: 404, message: "not found" }, 404);
	};
	return { calls, fetchFn, chats: () => calls.filter(item => item.url.includes("/chat/completion")) };
}

const loggedIn = () => {
	const storage = memoryStorage();
	saveAuth(COOKIE, "测试用户", storage, 1000);
	return storage;
};

test("parseCookieInput：认整段、Cookie 前缀、多行；没有 sessionid 就拒绝；属性项剔掉", () => {
	assert.equal(parseCookieInput(COOKIE).pairs.sessionid, "fake-session-1234");
	assert.equal(parseCookieInput(`Cookie: ${COOKIE}`).pairs.s_v_web_id, "verify_fake_fp");
	assert.equal(parseCookieInput("sessionid=abc\nPath=/; Domain=.doubao.com").cookie, "sessionid=abc");
	assert.equal(parseCookieInput("foo=bar; baz=qux"), null);
	assert.equal(parseCookieInput(""), null);
	assert.match(maskCookie(parseCookieInput(COOKIE).pairs), /已保存 4 项（sessionid …1234）/);
});

test("凭证只存 SiriLLMAuth，状态只回掩码，清除一并清会话", () => {
	const storage = loggedIn();
	assert.ok(storage.data[AUTH_KEY].cookie.includes("sessionid="));
	const status = authStatus(storage);
	assert.equal(status.saved, true);
	assert.equal(status.nickname, "测试用户");
	assert.ok(!JSON.stringify(status).includes("fake-session"), "状态里不能有 Cookie 本身");
	clearAuth(storage);
	assert.equal(authStatus(storage).saved, false);
	assert.deepEqual(Object.keys(storage.data), []);
});

test("parseSse：补丁追加/替换/删除、思考块剔除、CHUNK_DELTA、正常结束才算成功", () => {
	const raw = sse([
		["SSE_ACK", { ack_client_meta: { conversation_id: "c9", section_id: "s9" } }],
		["STREAM_MSG_NOTIFY", {
			meta: { message_id: "m1", conversation_id: "c9", index_in_conv: 4 },
			content: { content_block: [
				{ block_id: "think", block_type: 10040, content: { text_block: { text: "思考过程" } } },
				{ block_id: "body", block_type: 10000, content: { text_block: { text: "第一段" } } },
				{ block_id: "gone", block_type: 10000, content: { text_block: { text: "要删的" } } },
			] },
		}],
		["STREAM_CHUNK", { message_id: "m1", patch_op: [
			{ patch_object: 1, patch_type: 1, patch_value: { content_block: [{ block_id: "body", block_type: 10000, content: { text_block: { text: "，续上" } } }] } },
			{ patch_object: 1, patch_type: 3, patch_value: { content_block: [{ block_id: "gone", block_type: 10000 }] } },
			{ patch_object: 50, patch_value: { ext: { context_window_usage: "{}" } } },
		] }],
		["CHUNK_DELTA", { text: "。" }],
		["SSE_REPLY_END", { end_type: 3 }],
	]);
	const parsed = parseSse(raw);
	assert.equal(parsed.text, "第一段，续上。");
	assert.equal(parsed.conversationId, "c9");
	assert.equal(parsed.lastMessageIndex, 4);
	assert.throws(() => parseSse(raw.replace('"end_type":3', '"end_type":1')), /没传完/);
	assert.throws(() => parseSse(sse([["SSE_REPLY_END", { end_type: 3 }]])), /没有返回正文/);
	assert.throws(() => parseSse(sse([["STREAM_ERROR", { error_code: 710012001, error_msg: "login invalid" }]])), /登录已失效/);
});

test("parseSse：搜索引用块捞出来拼回，最多 3 条，不编造", () => {
	const raw = sse([
		["STREAM_MSG_NOTIFY", {
			meta: { message_id: "m1", conversation_id: "c1", index_in_conv: 2 },
			content: { content_block: [
				{ block_id: "search", block_type: 10001, content: { sqrb: { results: [
					{ title: "新闻标题一", url: "https://www.example.com/a", source_name: "示例新闻" },
					{ title: "新闻标题二", url: "https://news.example.org/b" },
					{ title: "重复", url: "https://www.example.com/a" },
					{ title: "第三条", url: "https://c.example.net/c" },
					{ title: "第四条不该出现", url: "https://d.example.net/d" },
				] } } },
				{ block_id: "body", block_type: 10000, content: { text_block: { text: "时事回答。" } } },
			] },
		}],
		["SSE_REPLY_END", { end_type: 3 }],
	]);
	const parsed = parseSse(raw);
	assert.equal(parsed.citations.length, 3);
	const shown = withCitations(parsed.text, parsed.citations);
	assert.match(shown, /时事回答。\n\n来源：\n1\. 新闻标题一（示例新闻）\n2\. 新闻标题二（news\.example\.org）/);
	assert.ok(!shown.includes("第四条"));
	assert.equal(withCitations("正文", []), "正文");
});

test("buildChatBody：消费级与工作模式参数分开，复用对话只带新一句", () => {
	const consumer = buildChatBody({ text: "新一句", mode: "consumer", modelKey: "0", reasoning: 3, conversation: { id: "conv-1", lastMessageIndex: 6, sectionId: "sec" } });
	assert.equal(consumer.client_meta.conversation_id, "conv-1");
	assert.equal(consumer.client_meta.last_message_index, 6);
	assert.equal(consumer.option.need_create_conversation, false);
	assert.equal(consumer.option.agent_mode, 2);
	assert.equal(consumer.option.conversation_mode, 1);
	assert.equal(consumer.option.aggregate_params.mode_id, "");
	assert.equal(consumer.messages[0].content_block.at(-1).content.text_block.text, "新一句");

	const work = buildChatBody({ text: "干活", mode: "work", modelKey: "9", reasoning: 3 });
	assert.equal(work.option.agent_mode, 1);
	assert.equal(work.option.conversation_mode, 2);
	assert.equal(work.option.aggregate_params.mode_id, "3");
	assert.equal(work.option.need_create_conversation, true);
});

test("chatDoubao：首次自动建固定对话并持久化，第二次复用同一 conversation_id", async () => {
	const storage = loggedIn();
	const server = fakeServer({
		chat: (request, nth) => ({
			status: 200,
			headers: { "content-type": "text/event-stream" },
			body: replySse({ index: nth * 2, text: `第 ${nth} 次回答` }),
		}),
	});
	const first = await chatDoubao(CFG, { text: "第一句" }, { fetchFn: server.fetchFn, storage, now: 2000 });
	assert.equal(first.text, "第 1 次回答");
	assert.equal(authStatus(storage).consumer.turns, 1);

	const second = await chatDoubao(CFG, { text: "追问一句" }, { fetchFn: server.fetchFn, storage, now: 3000 });
	assert.equal(second.text, "第 2 次回答");
	const bodies = server.chats().map(item => JSON.parse(item.body));
	assert.equal(bodies[0].client_meta.conversation_id, "");
	assert.equal(bodies[0].option.need_create_conversation, true);
	assert.equal(bodies[1].client_meta.conversation_id, "conv-1");
	assert.equal(bodies[1].client_meta.last_message_index, 2);
	assert.equal(bodies[1].messages[0].content_block.at(-1).content.text_block.text, "追问一句");
	// Cookie 只出现在请求头，不进请求体
	assert.ok(server.chats()[0].headers.Cookie.includes("sessionid="));
	assert.ok(!server.chats()[0].body.includes("fake-session"));
	// 身份/启动只打一次（缓存）
	assert.equal(server.calls.filter(item => item.url.includes("/passport/")).length, 1);

	resetConversation("consumer", storage);
	assert.equal(authStatus(storage).consumer, null);
});

test("chatDoubao：没填 Cookie、Cookie 失效、429、风控验证，错误都分行能看懂", async () => {
	const empty = memoryStorage();
	await assert.rejects(chatDoubao(CFG, { text: "hi" }, { fetchFn: fakeServer().fetchFn, storage: empty }), /还没登录豆包[\s\S]*手机登录/);

	const expired = fakeServer({ identity: { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ code: 0, data: { error_code: 13, description: "会话过期" } }) } });
	await assert.rejects(chatDoubao(CFG, { text: "hi" }, { fetchFn: expired.fetchFn, storage: loggedIn() }), /登录已失效[\s\S]*手机登录/);

	const limited = fakeServer({ chat: () => ({ status: 429, headers: { "content-type": "application/json" }, body: JSON.stringify({ error_code: 710012004, error_msg: "rate limited" }) }) });
	await assert.rejects(chatDoubao(CFG, { text: "hi" }, { fetchFn: limited.fetchFn, storage: loggedIn() }), /限流了（429）/);

	const storage = loggedIn();
	const challenged = fakeServer({ chat: () => ({ status: 403, headers: { "content-type": "application/json" }, body: JSON.stringify({ error_code: 710022004, error_msg: "rate limited", extra: { decision: JSON.stringify({ type: "verify" }) } }) }) });
	await assert.rejects(chatDoubao(CFG, { text: "hi" }, { fetchFn: challenged.fetchFn, storage, now: 5000 }), /人工验证/);
	// 冷却期内直接提示，不再打上游
	const before = challenged.calls.length;
	await assert.rejects(chatDoubao(CFG, { text: "hi" }, { fetchFn: challenged.fetchFn, storage, now: 6000 }), /冷却中/);
	assert.equal(challenged.calls.length, before);
});

test("classifyError：两种信封、decision 区分限流与风控", () => {
	assert.equal(classifyError({ data: { error_code: 13, description: "会话过期" } }).kind, "expired");
	assert.equal(classifyError({ error_code: 710012004 }).kind, "rate");
	assert.equal(classifyError({ error_code: 710012004, extra: { decision: '{"type":"verify"}' } }).kind, "challenge");
	assert.equal(classifyError({}, 429).kind, "rate");
});

test("verifyCookie：身份通过回昵称，过期拒绝", async () => {
	const ok = await verifyCookie(COOKIE, { fetchFn: fakeServer().fetchFn });
	assert.equal(ok.nickname, "测试用户");
	const expired = fakeServer({ identity: { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ code: 0, data: { user_id_str: "0", is_visitor_account: true } }) } });
	await assert.rejects(verifyCookie(COOKIE, { fetchFn: expired.fetchFn }), /登录已失效/);
	await assert.rejects(verifyCookie("foo=bar", { fetchFn: fakeServer().fetchFn }), /没有 sessionid/);
});

test("chatDoubao 工作模式：同 Cookie、模式参数切换、固定对话与消费级分开存", async () => {
	const storage = loggedIn();
	const server = fakeServer();
	await chatDoubao({ ...CFG, doubaoWorkMode: true }, { text: "工作问题" }, { fetchFn: server.fetchFn, storage, now: 2000 });
	const body = JSON.parse(server.chats()[0].body);
	assert.equal(body.option.conversation_mode, 2);
	assert.equal(body.option.model_config.model_item_key, "9");
	assert.equal(authStatus(storage).work.turns, 1);
	assert.equal(authStatus(storage).consumer, null);
});

test("chatDoubao 图片：上传失败时有文字降级、只有图片报错不瞎编", async () => {
	const storage = loggedIn();
	const server = fakeServer();
	// prepare_upload 路径不在假服务器里，会 404 -> 上传失败
	const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);
	const reply = await chatDoubao(CFG, { text: "这张图说什么", images: [{ data: png.toString("base64") }] }, { fetchFn: server.fetchFn, storage, now: 2000 });
	assert.match(reply.text, /截图没能上传到豆包，这次只按文字回答/);
	await assert.rejects(
		chatDoubao(CFG, { text: "", images: [{ data: png.toString("base64") }] }, { fetchFn: server.fetchFn, storage, now: 3000 }),
		/没法看图/,
	);
});

test("sha256 / crc32 / ImageX 签名与 node:crypto 对照", () => {
	const data = new TextEncoder().encode("siri-doubao-test");
	assert.equal(Buffer.from(sha256(data)).toString("hex"), createHash("sha256").update(data).digest("hex"));
	assert.equal(crc32Hex(new TextEncoder().encode("123456789")), "cbf43926");
	const signed = signImagex({
		accessKey: "AKTEST",
		secretKey: "secret-test",
		sessionToken: "token-test",
		method: "GET",
		host: "imagex.example.com",
		query: { Action: "ApplyImageUpload", Version: "2018-08-01", ServiceId: "svc" },
		date: new Date("2026-12-16T00:00:00Z"),
	});
	assert.match(signed.headers.Authorization, /^AWS4-HMAC-SHA256 Credential=AKTEST\/20261216\/cn-north-1\/imagex\/aws4_request, SignedHeaders=host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/);
	// 用 node:crypto 独立复算签名
	const amzDate = "20261216T000000Z";
	const payloadHash = createHash("sha256").update("").digest("hex");
	const canonical = ["GET", "/", signed.canonicalQuery, `host:imagex.example.com\nx-amz-date:${amzDate}\nx-amz-security-token:token-test\n`, "host;x-amz-date;x-amz-security-token", payloadHash].join("\n");
	const scope = "20261216/cn-north-1/imagex/aws4_request";
	const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
	const hmac = (key, text) => createHmac("sha256", key).update(text).digest();
	const key = hmac(hmac(hmac(hmac("AWS4secret-test", "20261216"), "cn-north-1"), "imagex"), "aws4_request");
	assert.ok(signed.headers.Authorization.endsWith(createHmac("sha256", key).update(toSign).digest("hex")));
});

test("chatDoubao 图片：ImageX 上传全流程成功，附件块挂进固定对话", async () => {
	const storage = loggedIn();
	const server = fakeServer();
	const seen = [];
	const fetchFn = async request => {
		seen.push(request);
		const json = body => ({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
		if (request.url.includes("/alice/resource/prepare_upload")) {
			return json({ code: 0, data: { upload_auth_token: { access_key: "AK", secret_key: "SK", session_token: "TK" }, service_id: "svc" } });
		}
		if (request.url.includes("Action=ApplyImageUpload")) {
			// 走豆包 /top/v1 代理、带 Cookie，不直连 ImageX 域名
			assert.ok(request.url.startsWith("https://www.doubao.com/top/v1?"), request.url);
			assert.ok(request.url.includes("s=jdnfglwfkl"));
			assert.match(request.headers.Authorization, /^AWS4-HMAC-SHA256 Credential=AK\//);
			assert.ok(request.headers.Cookie.includes("sessionid="));
			return json({ Result: { UploadAddress: { StoreInfos: [{ StoreUri: "tos-cn-i-svc/abc123.png", Auth: "tos-auth" }], UploadHosts: ["tos.example.com"], SessionKey: "sess-key" } } });
		}
		if (request.url.includes("tos.example.com/upload/v1/")) {
			assert.equal(request.headers.Authorization, "tos-auth");
			// 二进制 body 必须是 Uint8Array，ArrayBuffer 在 $httpClient 里会被当普通对象、图变空
			assert.ok(request.body instanceof Uint8Array);
			assert.equal(request.bodyBytes, undefined);
			return json({ code: 2000, message: "success" });
		}
		if (request.url.includes("Action=CommitImageUpload")) {
			assert.deepEqual(JSON.parse(request.body), { SessionKey: "sess-key" });
			// Commit 的 Uri 是短形式，附件不能用它
			return json({ Result: { Results: [{ Uri: "abc123", UriStatus: 2000 }], PluginResult: [{ ImageUri: "abc123", ImageWidth: 100, ImageHeight: 200, ImageFormat: "png" }] } });
		}
		if (request.url.includes("/alice/message/pre_handle_v2_without_conv")) {
			return json({ code: 0, data: { pre_generate_id: "pre-1" } });
		}
		if (request.url.includes("/alice/message/get_file_url")) {
			assert.deepEqual(JSON.parse(request.body).uris, ["tos-cn-i-svc/abc123.png"]);
			return json({ code: 0, data: { file_urls: [{ uri: "tos-cn-i-svc/abc123.png", main_url: "https://cdn.example.com/abc123.png" }] } });
		}
		return server.fetchFn(request);
	};
	const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);
	const reply = await chatDoubao(CFG, { text: "看这张截图", images: [{ data: png.toString("base64") }] }, { fetchFn, storage, now: 2000 });
	assert.ok(!reply.text.includes("没能上传"));
	const body = JSON.parse(server.chats()[0].body);
	const blocks = body.messages[0].content_block;
	assert.equal(blocks[0].block_type, 10052);
	const attachment = blocks[0].content.attachment_block.attachments[0];
	assert.equal(attachment.image.uri, "tos-cn-i-svc/abc123.png");
	assert.equal(attachment.image.image_ori.url, "https://cdn.example.com/abc123.png");
	assert.equal(attachment.image.image_ori.width, 100);
	assert.equal(blocks[1].content.text_block.text, "看这张截图");
	// 登记用的 identifier / local_message_id 必须和消息里的一致
	const register = seen.find(item => item.url.includes("pre_handle_v2_without_conv"));
	const registerBody = JSON.parse(register.body);
	assert.equal(registerBody.uplink_entity.identifier, attachment.identifier);
	assert.equal(registerBody.uplink_entity.entity_content.image.key, "tos-cn-i-svc/abc123.png");
	assert.equal(registerBody.local_message_id, body.messages[0].local_message_id);
});

test("chatDoubao 图片：TOS 回 code 非 2000、Commit UriStatus 非 2000 都算上传失败，不挂空图", async () => {
	const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);
	const makeFetch = ({ tosCode = 2000, uriStatus = 2000 } = {}) => {
		const server = fakeServer();
		const fetchFn = async request => {
			const json = body => ({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
			if (request.url.includes("/alice/resource/prepare_upload")) return json({ code: 0, data: { upload_auth_token: { access_key: "AK", secret_key: "SK", session_token: "TK" }, service_id: "svc" } });
			if (request.url.includes("Action=ApplyImageUpload")) return json({ Result: { UploadAddress: { StoreInfos: [{ StoreUri: "tos-cn-i-svc/abc123.png", Auth: "tos-auth" }], UploadHosts: ["tos.example.com"], SessionKey: "sess-key" } } });
			if (request.url.includes("tos.example.com/upload/v1/")) return json({ code: tosCode, message: tosCode === 2000 ? "success" : "crc mismatch" });
			if (request.url.includes("Action=CommitImageUpload")) return json({ Result: { Results: [{ Uri: "abc123", UriStatus: uriStatus }] } });
			return server.fetchFn(request);
		};
		return { server, fetchFn };
	};
	for (const options of [{ tosCode: 4001 }, { uriStatus: 4001 }]) {
		const { server, fetchFn } = makeFetch(options);
		const reply = await chatDoubao(CFG, { text: "看这张截图", images: [{ data: png.toString("base64") }] }, { fetchFn, storage: loggedIn(), now: 2000 });
		assert.match(reply.text, /截图没能上传到豆包，这次只按文字回答/);
		const body = JSON.parse(server.chats()[0].body);
		assert.ok(body.messages[0].content_block.every(block => block.block_type !== 10052), "失败时不许挂附件块");
	}
});

test("手机登录捕获：窗外不抓、窗内合并、过期不抓、状态只回掩码", () => {
	const storage = memoryStorage();
	const url = "https://www.doubao.com/chat";
	// 窗没开：什么都不存
	assert.deepEqual(captureCookie({ url, cookieHeader: COOKIE }, storage, 1000), { captured: false, first: false });
	assert.equal(storage.data[CAPTURE_KEY], undefined);

	startCapture(storage, 1000);
	// 非豆包域名不抓
	assert.equal(captureCookie({ url: "https://example.com/", cookieHeader: COOKIE }, storage, 2000).captured, false);
	// 登录前只有指纹：合并但还没 sessionid
	assert.deepEqual(captureCookie({ url, cookieHeader: "s_v_web_id=verify_fake_fp; ttwid=fake-ttwid" }, storage, 3000), { captured: false, first: false });
	// 登录后 sessionid 落地：第一次抓到
	assert.deepEqual(captureCookie({ url, cookieHeader: "sessionid=fake-session-1234; sessionid_ss=fake-session-1234" }, storage, 4000), { captured: true, first: true });
	// 重复捕获：合并更新，不再算第一次；新 sessionid 覆盖旧的
	assert.deepEqual(captureCookie({ url, cookieHeader: "sessionid=fake-session-9999" }, storage, 5000), { captured: true, first: false });
	assert.match(captureCandidate(storage), /sessionid=fake-session-9999/);
	assert.match(captureCandidate(storage), /s_v_web_id=verify_fake_fp/);
	// 状态只回掩码，不含 Cookie 值
	const status = captureStatus(storage, 6000);
	assert.equal(status.open, true);
	assert.equal(status.captured, true);
	assert.match(status.hint, /sessionid …9999/);
	assert.ok(!JSON.stringify(status).includes("fake-session"));
	assert.ok(!JSON.stringify(authStatus(storage, 6000)).includes("fake-session"));
	// 过期后不抓
	assert.equal(captureCookie({ url, cookieHeader: "sessionid=late" }, storage, 1000 + 10 * 60 * 1000 + 1).captured, false);
	assert.equal(captureStatus(storage, 1000 + 10 * 60 * 1000 + 1).open, false);
	// 取消/关窗清候选
	stopCapture(storage);
	assert.equal(captureCandidate(storage), null);
	assert.equal(storage.data[CAPTURE_KEY], undefined);
});

test("手机登录捕获：重新开窗清掉旧候选，候选验过身份才进 SiriLLMAuth", async () => {
	const storage = memoryStorage();
	startCapture(storage, 1000);
	captureCookie({ url: "https://www.doubao.com/chat", cookieHeader: COOKIE }, storage, 2000);
	startCapture(storage, 3000);
	assert.equal(captureCandidate(storage), null, "新一轮不能拿旧候选冒充");
	captureCookie({ url: "https://www.doubao.com/chat", cookieHeader: COOKIE }, storage, 4000);
	const server = fakeServer();
	const verified = await verifyCookie(captureCandidate(storage), { fetchFn: server.fetchFn });
	saveAuth(verified.cookie, verified.nickname, storage, 5000);
	stopCapture(storage);
	assert.equal(authStatus(storage, 6000).saved, true);
	assert.equal(authStatus(storage, 6000).nickname, "测试用户");
	assert.equal(storage.data[CAPTURE_KEY], undefined);
});
