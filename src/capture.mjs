import { captureCookie } from "./doubao.mjs";
import { headerOf } from "./headers.mjs";
import { complete, log, setLogLevel } from "./log.mjs";
import { notify } from "./notify.mjs";
import { loadArgs } from "./settings.mjs";

/**
 * 豆包手机登录捕获钩子：挂在 www.doubao.com 的 http-request 上。
 * 平时只读一下捕获窗开关就原样放行；面板开了 10 分钟捕获窗时，
 * 把 Safari 登录豆包后请求头里的 Cookie 合并存为候选（不打印任何值），
 * 第一次抓到 sessionid 弹一条通知。请求本身永远原样放行，不改不拦。
 */
export function run() {
	try {
		setLogLevel(loadArgs().LogLevel);
		const request = globalThis.$request ?? {};
		const result = captureCookie({ url: request.url ?? "", cookieHeader: headerOf(request.headers, "cookie") });
		if (result.first) {
			log.info("豆包手机登录：已捕获登录态，等待面板检查");
			notify("Siri 大模型", "豆包登录已捕获", "回到设置面板点「检查登录」完成保存。");
		}
	} catch (error) {
		log.warn(`豆包捕获钩子出错（请求已原样放行）：${error?.message ?? error}`);
	}
	complete({});
}
