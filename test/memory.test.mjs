import assert from "node:assert/strict";
import { test } from "node:test";
import {
	addMemory,
	buildExtractionPrompt,
	buildMemoryPrompt,
	clearAutoMemory,
	deleteMemory,
	forgetMemory,
	loadMemory,
	normalizeStore,
	parseExtraction,
	parseMemoryCommand,
	recallMemory,
	saveMemory,
} from "../src/memory.mjs";

const fakeStorage = () => {
	const map = new Map();
	return {
		map,
		get: key => map.get(key),
		set: (key, value) => (map.set(key, value), true),
		remove: key => map.delete(key),
	};
};

test("显式记住 -> 存储 -> 召回注入", () => {
	const storage = fakeStorage();
	let store = loadMemory(storage);
	const added = addMemory(store, { text: "我住在莆田仙游", now: 1000 });
	assert.equal(added.ok, true);
	store = added.store;
	assert.equal(saveMemory(storage, store), true);
	const reloaded = loadMemory(storage);
	const prompt = buildMemoryPrompt(reloaded, "仙游明天天气怎么样");
	assert.match(prompt, /莆田仙游/);
	// 不相关的问题不注入普通条目
	assert.equal(buildMemoryPrompt(reloaded, "帮我写一首诗"), "");
});

test("去重与秘密过滤", () => {
	let store = normalizeStore(null);
	store = addMemory(store, { text: "我喜欢喝乌龙茶", now: 1 }).store;
	const again = addMemory(store, { text: "我喜欢喝乌龙茶。", now: 2 });
	assert.equal(again.deduped, true);
	assert.equal(again.store.entries.length, 1);
	assert.equal(addMemory(store, { text: "我的密钥是 sk-1234567890abcdefghij" }).ok, false);
	assert.equal(addMemory(store, { text: "身份证 350321200101011234" }).ok, false);
});

test("指令识别", () => {
	assert.deepEqual(parseMemoryCommand("记住我下周三要去福州考试"), { type: "remember", text: "我下周三要去福州考试" });
	assert.deepEqual(parseMemoryCommand("帮我记一下，我不吃香菜"), { type: "remember", text: "我不吃香菜" });
	assert.deepEqual(parseMemoryCommand("忘掉我不吃香菜这件事"), { type: "forget", query: "我不吃香菜" });
	assert.deepEqual(parseMemoryCommand("你记得我什么"), { type: "list" });
	assert.equal(parseMemoryCommand("记住这个单词怎么读"), null);
	assert.equal(parseMemoryCommand("今天天气怎么样"), null);
});

test("忘掉：明确匹配才删，分不清给候选", () => {
	let store = normalizeStore(null);
	store = addMemory(store, { text: "我不吃香菜", now: 1 }).store;
	store = addMemory(store, { text: "我不吃葱", now: 2 }).store;
	const removed = forgetMemory(store, "不吃香菜");
	assert.equal(removed.ok, true);
	assert.equal(removed.store.entries.length, 1);
	const ambiguous = forgetMemory(store, "不吃");
	assert.equal(ambiguous.ok, false);
	assert.ok(ambiguous.candidates.length >= 1);
});

test("pinned 常驻召回、容量淘汰先 auto", () => {
	let store = normalizeStore(null);
	store = addMemory(store, { text: "回答尽量简短", pinned: true, now: 1 }).store;
	for (let i = 0; i < 210; i++) store = addMemory(store, { text: `自动事实编号${i}号`, source: "auto", now: 10 + i }).store;
	assert.ok(store.entries.length <= 200);
	assert.ok(store.entries.some(e => e.pinned));
	const { recalled } = recallMemory(store, "随便问点什么");
	assert.ok(recalled.some(e => e.text === "回答尽量简短"));
});

test("面板删除与清 auto", () => {
	let store = normalizeStore(null);
	store = addMemory(store, { text: "显式条目甲", now: 1 }).store;
	store = addMemory(store, { text: "自动条目乙", source: "auto", now: 2 }).store;
	const id = store.entries[0].id;
	assert.equal(deleteMemory(store, id).entries.length, 1);
	const cleared = clearAutoMemory(store);
	assert.equal(cleared.entries.length, 1);
	assert.equal(cleared.entries[0].source, "explicit");
});

test("自动提炼提示词与解析（含秘密过滤）", () => {
	assert.match(buildExtractionPrompt("我搬到厦门了", "好的"), /JSON/);
	const parsed = parseExtraction('[{"text":"用户搬到了厦门","type":"user"},{"text":"密钥 sk-1234567890abcdefghij","type":"user"}]');
	assert.equal(parsed.length, 1);
	assert.equal(parsed[0].source, "auto");
	assert.deepEqual(parseExtraction("不是 JSON"), []);
});

test("坏存储不抛错", () => {
	assert.deepEqual(normalizeStore("垃圾"), { version: 1, summary: "", entries: [] });
	assert.deepEqual(normalizeStore({ entries: "x" }).entries, []);
});
