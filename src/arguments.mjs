import { DEFAULT_ACCOUNT_TEXT } from "./config.mjs";
import { DEFAULT_PROVIDER, PROVIDERS } from "./providers.mjs";

/**
 * 官方服务商的「密钥 + 模型名」两个参数。
 * @param {string} id PROVIDERS 里的名称
 * @returns {{name:string,value:string,desc:string[]}[]} 两个参数的定义
 */
const official = id => {
	const { arg, label, model } = PROVIDERS[id];
	return [
		{ name: `${arg}Key`, value: "", desc: [`[${label}] 密钥`, "在官方开发者平台创建，网页版的订阅登录不能用。"] },
		{ name: `${arg}Model`, value: model, desc: [`[${label}] 模型名称`, "改成你的账号能用的模型。"] },
	];
};

/** 开关类参数的取值：1 开 0 关（Stash 的覆写参数里做成开关） */
export const ON_OFF = ["1", "0"];

/**
 * 模块参数表：名称、默认值、说明（desc 数组的每一项占一行）。
 * Surge 的 #!arguments、#!arguments-desc，Loon 的 [Argument]，Stash 的 arguments，还有各脚本的 argument 都由它生成，不会和代码对不上。
 * options 是只能从几个值里选的参数（Loon 里做成下拉，Stash 里做成单选列表或开关）。
 */
export const ARGUMENTS = [
	{
		name: "Provider",
		value: DEFAULT_PROVIDER,
		options: Object.keys(PROVIDERS),
		desc: ["[对话] 现在用哪一家", "    ├ grok: Grok（xAI）", "    ├ claude: Claude（Anthropic）", "    ├ openai: ChatGPT（OpenAI）", "    ├ gemini: Gemini（Google）", "    ├ deepseek: DeepSeek", "    ├ relay: 普通中转（OpenAI 兼容）", "    └ doubao: 豆包（面板点手机登录，Safari 登录自动捕获）", "想换一家，只改这一项。"],
	},
	...["grok", "claude", "openai", "gemini", "deepseek"].flatMap(official),
	{ name: "RelayURL", value: "", desc: ["[中转] 地址", "写到 /v1 为止，例如 https://example.com/v1。", "只写域名时会自动补上 /v1。"] },
	{ name: "RelayKey", value: "", desc: ["[中转] 密钥", "自己搭的中转不需要密钥时可以留空。"] },
	{ name: "RelayModel", value: "", desc: ["[中转] 模型名称", "按中转给的名称填写，必填。"] },
	{ name: "RelayFormat", value: "openai", options: ["openai", "responses", "anthropic"], desc: ["[中转] 接口格式", "    ├ openai: OpenAI Chat 格式（/chat/completions）", "    ├ responses: OpenAI Responses 格式（/responses，支持 GPT 联网）", "    └ anthropic: Claude 格式（/messages，支持 Claude/Gemini 联网）", "不确定就保持 openai。"] },
	{ name: "ThinkingLevel", value: "", desc: ["[对话] 思考强度", "留空按内置自动策略；支持模型对应的档位（如 minimal / low / medium / high / xhigh / max / none / off）或自定义值。"] },
	{ name: "WebSearch", value: "0", options: ON_OFF, desc: ["[联网] 联网搜索", "    ├ 1: Siri 对话和视觉智能先上网搜索再回答并附来源卡片", "    └ 0: 不联网（默认）", "支持内置 Grok / Claude / ChatGPT / Gemini / DeepSeek（deepseek-flash），以及 Responses / Claude 格式的中转与自定义服务商。"] },
	{
		name: "DoubaoModel",
		value: "fast",
		options: ["fast", "expert"],
		desc: ["[豆包] 消费级对话档位", "    ├ fast: 快速（默认，不思考，适合语音问答）", "    └ expert: 专家（会思考，更慢）", "豆包不用密钥：在设置面板「模型」页选豆包，点手机登录去 Safari 登录。", "Cookie 只存手机本地，不进参数表。"],
	},
	{ name: "DoubaoWorkMode", value: "0", options: ON_OFF, desc: ["[豆包] 工作模式", "    ├ 1: 用豆包工作模式（消耗工作额度，历史落工作区）", "    └ 0: 消费级对话（默认，历史落豆包 App）", "和消费级共用同一份 Cookie，只换模式参数。签到绝不代签。"] },
	{ name: "DoubaoWorkModel", value: "9", desc: ["[豆包] 工作模式模型", "填工作模式的 model_item_key：9 是自动，其余按豆包工作菜单里的 key 填。", "只在工作模式打开时生效。"] },
	{ name: "LocalMemory", value: "0", options: ON_OFF, desc: ["[记忆] 本地显式记忆账本", "    ├ 1: 「记住…」「忘掉…」「你记得我什么」由脚本本地处理", "    └ 0: 关闭（默认）", "豆包模式默认靠豆包原生记忆，本地账本不注入，避免双份冲突。", "打开后，显式指令只进本地账本，不会同步到豆包。"] },
	{
		name: "ImageProvider",
		value: "",
		desc: ["[画图] 用哪一家画图", "    ├ grok", "    ├ openai", "    ├ gemini", "    └ relay: 用上面中转的地址和密钥", "留空表示不画图。", "密钥用上面对应那一家的。", "对话模型需要支持工具调用。"],
	},
	{ name: "ImageEditURL", value: "", desc: ["[画图] 允许接收参考图的中转地址", "留空只自动识别官方接口。与绘图地址一致时，按 OpenAI JSON 格式发送参考图到 /images/edits。"] },
	{ name: "ImageModel", value: "", desc: ["[画图] 模型名称", "留空用默认。用 relay 画图时必填。"] },
	{ name: "ImageThinkingLevel", value: "", desc: ["[画图] 思考强度", "留空按内置自动策略（Nano Banana 默认 minimal）；支持模型对应档位或自定义值。"] },
	{ name: "SystemPrompt", value: "", desc: ["[通用] 系统提示词", "留空用内置的。", "里面不要出现英文双引号。"] },
	{ name: "ComposePrompt", value: "", desc: ["[创作] 系统提示词", "写作工具里的「撰写」用。留空用内置的。", "里面不要出现英文双引号。", "输出格式的要求（正文加三条修改建议）会自动附在后面，不用写。"] },
	{ name: "VisionPrompt", value: "", desc: ["[视觉智能] 系统提示词", "相机识图用。留空用内置的。", "里面不要出现英文双引号。"] },
	{ name: "MaxTokens", value: "", desc: ["[通用] 回答最多多少 token", "留空由服务商决定（Claude 默认 16000）。"] },
	{ name: "Timeout", value: "60", desc: ["[通用] 最多等多少秒", "要等模型写完才会显示，画图更慢。", "范围 10 到 110，默认 60。"] },
	{ name: "Policy", value: "", desc: ["[通用] 请求模型时走哪个策略", "留空按你的规则自动选。", "连不上时，填你的代理策略组名称。"] },
	{
		name: "AccountText",
		value: DEFAULT_ACCOUNT_TEXT,
		desc: ["[设置页] 账号名处显示的文字", "可以用：{provider} 服务商、{model} 模型名、{balance} 余额。", "用「 · 」隔开成几段，哪一段的内容是空的，这一段就不显示。", "目前只有 DeepSeek 能查余额。"],
	},
	{ name: "ImageProtocol", value: "sync", options: ["sync", "sub2api"], desc: ["[画图] 中转绘图协议", "    ├ sync: 同步（默认）", "    └ sub2api: Sub2API 异步任务"] },
	{ name: "ImageWait", value: "20", options: ["20", "0", "10", "40"], desc: ["[画图] 异步轮询秒数", "    ├ 20: 20 秒（默认）", "    ├ 0: 只提交，稍后手动取回", "    ├ 10: 10 秒", "    └ 40: 40 秒"] },
	{ name: "EnableChat", value: "1", options: ON_OFF, desc: ["[接管] Siri 对话", "    ├ 1: 用你的模型回答（默认）", "    └ 0: 原样交给千问"] },
	{ name: "EnableCompose", value: "1", options: ON_OFF, desc: ["[接管] 写作工具里的「撰写」", "    ├ 1: 用你的模型来写（默认）", "    └ 0: 原样交给千问"] },
	{ name: "EnableVision", value: "1", options: ON_OFF, desc: ["[接管] 视觉智能（相机识图）", "    ├ 1: 用你的模型识图（默认），模型必须能识图", "    └ 0: 原样交给千问"] },
	{ name: "EnableAccount", value: "1", options: ON_OFF, desc: ["[接管] 设置页里的账号名", "    ├ 1: 显示「模型名 · 余额」（默认）", "    └ 0: 显示千问原来的账号"] },
	{ name: "LogLevel", value: "WARN", options: ["OFF", "ERROR", "WARN", "INFO", "DEBUG", "ALL"], desc: ["[调试] 日志等级", "    ├ OFF: 关闭", "    ├ ERROR: 只记录错误", "    ├ WARN: 警告及以上（默认）", "    ├ INFO: 信息及以上", "    ├ DEBUG: 调试", "    └ ALL: 全部"] },
];
