// 零成本端到端：本地 mock /v1/tools/{search,fetch}，验证参数、去重、合并、计费与 offset 续读。
// 用法：node mock-api.mjs <server.mjs>
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const serverPath = process.argv[2];
if (!serverPath) throw new Error("用法：node mock-api.mjs <server.mjs>");

const LONG = "0123456789".repeat(150); // 1500 字符
const TEN_URLS = Array.from({ length: 10 }, (_, i) => `https://example.com/p${i}`);

let rateLimitHits = 0;
const requests = [];
const remotePdf = Buffer.from("%PDF-mock-fixture");
const wavBytes = Buffer.from("RIFF\x00\xffmockwav", "latin1");

function searchResponse(query) {
  if (query === "empty") return { results: [] };
  if (query === "error200") return { error: { message: "mock upstream failure" } };
  if (query === "badurl") {
    return {
      results: [
        { title: "bad", url: "not-a-url", rerank_score: 1 },
        { title: "good", url: "https://example.com/a", rerank_score: 1, summary: "good summary" },
      ],
    };
  }
  if (query === "dup-a") {
    return { results: [{ title: "Dup", url: "https://example.com/dup", rerank_score: 1.1, authority: -1, summary: "short" }] };
  }
  if (query === "dup-b") {
    return {
      results: [{
        title: "Dup",
        url: "https://example.com/dup/",
        rerank_score: 2.2,
        authority: 4,
        summary: "a much longer summary",
        snippet: "snippet-b",
        content: "content-b",
      }],
    };
  }
  if (query === "rate") {
    rateLimitHits += 1;
    if (rateLimitHits === 1) {
      return { __status: 429, __headers: { "Retry-After": "0" }, error: { message: "rate limited" } };
    }
    return { results: [{ title: "Rate", url: "https://example.com/rate", rerank_score: 2 }] };
  }
  return { results: [{ title: `T ${query}`, url: `https://example.com/${encodeURIComponent(query)}`, rerank_score: 1.5, summary: `summary ${query}` }] };
}

function imageResponse({ type, query, need_content, image, count }) {
  if (query === "empty") return { type, results: [] };
  if (query === "error200") return { error: { message: `mock failure ${image?.base64 ?? ""}` } };
  // 同一来源页的不同图片，后项分数更高；不能沿用网页搜索的去重、重排逻辑。
  const results = [
    {
      image: { originurl: "https://example.com/original.jpg", image_alt: "alt-first",
        url: "https://example.com/temp.jpg", thumbnail_url: "https://example.com/thumb.jpg" },
      url: "https://example.com/gallery", title: "gallery-first", summary: "summary-first", snippet: "snippet-first",
      rerank_score: 0.1, authority: 2, date: "2026-01-01", site_name: "mock-gallery",
      content: need_content ? [
        { type: "text", text: "before-picture" },
        { type: "image", img_url: "https://example.com/inline.jpg", img_alt: "inline-alt" },
        { type: "text", text: "after-picture" },
      ] : [],
    },
    {
      image: { image_alt: "alt-second", url: null, thumbnail_url: null },
      url: "https://example.com/gallery", title: "gallery-second", rerank_score: 0.9,
    },
  ];
  if (image?.base64) {
    results[0].summary = `echo ${image.base64}`;
    results[0].snippet = `data:image/png;base64,${image.base64}`;
  }
  return { type, results: results.slice(0, count) };
}

function fetchResponse(url) {
  if (url === "https://example.com/long") return { title: "Long", content: LONG };
  if (url === "https://example.com/ellipsis") return { title: "Ellipsis", content: "abc…" };
  if (url === "https://example.com/cache") return { title: "Cache", content: "cache content" };
  if (url === "https://example.com/403") return { __status: 403, error: { message: "URL access denied (request_id: mock)" } };
  if (url === "https://example.com/error200") return { error: { message: "mock fetch failure" } };
  if (url === "https://example.com/empty") return { title: "", content: "" };
  if (url.startsWith("https://example.com/p")) {
    const index = Number(url.slice(-1));
    return { title: `P${index}`, content: `${index}:` + "x".repeat(4999) };
  }
  return { title: "", content: `content for ${url}` };
}

const server = createServer((req, res) => {
  // OCR/ASR 是 multipart，不能走下面的 utf8 JSON 解析。
  if (req.url === "/v1/tools/ocr" || req.url === "/v1/tools/asr") {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const latin = body.toString("latin1");
      const name = latin.match(/filename="([^"]+)"/)?.[1] ?? "unknown";
      const marker = latin.indexOf(`filename="${name}"`);
      const dataStart = marker < 0 ? -1 : latin.indexOf("\r\n\r\n", marker) + 4;
      const boundary = req.headers["content-type"]?.match(/boundary="?([^";]+)/)?.[1];
      const dataEnd = dataStart > 3 ? latin.indexOf(`\r\n--${boundary}`, dataStart) : -1;
      const uploaded = dataStart > 3 && dataEnd > dataStart ? body.subarray(dataStart, dataEnd) : Buffer.alloc(0);
      requests.push({ path: req.url, name, uploaded, headers: req.headers });
      if (name === "retry.wav" && requests.filter((r) => r.name === name).length === 1) {
        res.writeHead(429, { "Retry-After": "0" });
        res.end("rate limited");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/v1/tools/ocr") {
        res.end(JSON.stringify({
          page_count: 1,
          purpose: "text_recognition",
          pages: [{ index: 0, text: `uploaded:${name}:${uploaded.toString("latin1")}`, finish_reason: "stop" }],
        }));
      } else {
        res.end(JSON.stringify({ text: "mock transcript", duration_ms: 1500 }));
      }
    });
    return;
  }
  if (req.url.startsWith("/fixture/")) {
    requests.push({ path: req.url, method: req.method, headers: req.headers });
    const path = req.url.split("?")[0];
    const hops = Number(path.match(/\/(\d+)\.pdf$/)?.[1]);
    if (hops > 0) {
      res.writeHead(302, { Location: hops === 1 ? "sample.pdf" : `${hops - 1}.pdf` });
    } else if (path === "/fixture/unsafe.pdf") {
      res.writeHead(307, { Location: base.replace("://", "://user:private-marker@") + "/fixture/sample.pdf" });
    } else if (path === "/fixture/partial.pdf") {
      res.writeHead(206, { "Content-Range": `bytes 0-3/${remotePdf.length}` });
      return res.end(remotePdf.subarray(0, 4));
    } else if (path === "/fixture/sample.pdf") {
      return res.end(remotePdf);
    } else if (path === "/fixture/retry.wav") {
      return res.end(wavBytes);
    } else if (path === "/fixture/large.wav") {
      res.writeHead(200, { "Transfer-Encoding": "chunked" });
      res.write(Buffer.alloc(8 * 1024 * 1024));
      return res.end("x");
    } else if (path !== "/fixture/empty.pdf") {
      res.writeHead(404);
    }
    return res.end();
  }
  let raw = "";
  req.setEncoding("utf8");
  req.on("data", (chunk) => { raw += chunk; });
  req.on("end", () => {
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { body = { __parseError: raw }; }
    requests.push({ method: req.method, path: req.url, body, headers: req.headers });
    if (req.url === "/v1/tools/tts") {
      const audio = Buffer.alloc(64, 1);
      res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": audio.length });
      res.end(audio);
      return;
    }
    const spec = req.url === "/v1/tools/search"
      ? (["text_to_image", "image_to_image"].includes(body.type) ? imageResponse(body) : searchResponse(body.query))
      : req.url === "/v1/tools/fetch"
        ? fetchResponse(body.url)
        : { __status: 404, error: { message: "unknown path" } };
    const { __status, __headers, ...payload } = spec;
    res.writeHead(__status ?? 200, { "Content-Type": "application/json", ...(__headers ?? {}) });
    res.end(JSON.stringify(payload));
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

function startServer(env = {}) {
  const child = spawn(process.execPath, [serverPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      DEEPSEEK_API_BASE: base,
      DEEPSEEK_API_KEY: "test-key",
      DEEPSEEK_ALLOWED_DIRS: "",
      DEEPSEEK_SOURCE_URL_ALLOW_PRIVATE: "",
      DEEPSEEK_ENABLED_TOOLS: "",
      DEEPSEEK_SEARCH_CACHE_TTL_MS: "300000",
      DEEPSEEK_CACHE_MAX_ENTRIES: "200",
      ...env,
    },
  });
  let buffer = "";
  const waiting = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  });
  child.stderr.resume();
  let id = 1;
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const myId = id++;
      const timer = setTimeout(() => {
        waiting.delete(myId);
        reject(new Error(`${method} 超时`));
      }, 15_000);
      waiting.set(myId, (message) => { clearTimeout(timer); resolve(message); });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: myId, method, params })}\n`);
    });
  return { child, call, stop: () => { child.stdin.end(); } };
}

const { child, call, stop } = startServer();
await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mock", version: "1" } });

let pass = 0;
const fails = [];
const ok = (label, cond, detail = "") => {
  if (cond) { pass += 1; console.log(`  ✓ ${label}`); }
  else { fails.push(label); console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); }
};
const txt = (response) => response.result?.content?.[0]?.text ?? JSON.stringify(response.error);
const isErr = (response) => response.result?.isError === true;
const search = (args) => call("tools/call", { name: "deepseek_search", arguments: args });
const fetchPages = (args) => call("tools/call", { name: "deepseek_fetch", arguments: args });

function bodyOf(text) {
  const lines = text.split("\n");
  const titleIndex = lines.findIndex((line) => line.startsWith("标题："));
  if (titleIndex < 0) return "";
  const end = lines.findIndex((line, index) => index > titleIndex && (line.startsWith("（已截断") || line.startsWith("本次按")));
  return lines.slice(titleIndex + 1, end < 0 ? undefined : end).join("\n").replace(/\n+$/, "");
}

console.log("\n【工具清单与标注】");
const tools = (await call("tools/list", {})).result.tools;
ok("返回 6 个工具", tools.length === 6, String(tools.length));
const searchTool = tools.find((tool) => tool.name === "deepseek_search");
const ttsTool = tools.find((tool) => tool.name === "deepseek_tts");
ok("search 标注 readOnly/openWorld", searchTool?.annotations?.readOnlyHint === true && searchTool?.annotations?.openWorldHint === true);
ok("tts 标注可写", ttsTool?.annotations?.readOnlyHint === false);
ok("tts 暴露 output_path", Boolean(ttsTool?.inputSchema?.properties?.output_path));

console.log("\n【搜索：重复查询与跨查询合并】");
const dedupe = await search({ queries: ["same", " same ", "same"], count: 2 });
ok("重复查询只发一次请求", requests.filter((r) => r.path === "/v1/tools/search" && r.body.query === "same").length === 1);
ok("输出标注合并数量", txt(dedupe).includes("已合并 2 条重复查询"), txt(dedupe).split("\n")[0]);

const merge = await search({ queries: ["dup-a", "dup-b"] });
const mergeText = txt(merge);
ok("跨查询 URL 去重", mergeText.includes("去重后 1 条结果"), mergeText.split("\n")[0]);
ok("冲突分数取最高", mergeText.includes("score 2.20"), mergeText);
ok("摘要取更长的一份", mergeText.includes("a much longer summary"));
ok("标注命中 2 个查询", mergeText.includes("命中 2 个查询"));
ok("按 2 次成功请求计费", mergeText.includes("按 2 次成功请求计费"), mergeText.split("\n")[1]);

console.log("\n【搜索：参数透传与本地校验】");
const params = await search({
  queries: ["capture"],
  count: 3,
  need_content: true,
  ori_question: "原始问题",
  localization: "1.2.3.4",
  max_summary_chars: 300,
});
const capturedRequest = requests.at(-1);
const captured = capturedRequest.body;
ok("count 透传", captured.count === 3, JSON.stringify(captured));
ok("need_content 透传", captured.need_content === true);
ok("ori_question 透传", captured.ori_question === "原始问题");
ok("localization 透传", captured.localization === "1.2.3.4");
ok("请求带 User-Agent", String(capturedRequest.headers["user-agent"] ?? "").startsWith("deepseek-tool-apis-mcp/"), capturedRequest.headers["user-agent"]);
ok("合法参数调用成功", !isErr(params));

const beforeIp = requests.length;
const badIp = await search({ queries: ["x"], localization: "not-an-ip" });
ok("非法 IP 本地拒绝", isErr(badIp) && txt(badIp).includes("合法 IP"), txt(badIp));
ok("非法 IP 不产生请求", requests.length === beforeIp);

const badQuestion = await search({ queries: ["x"], ori_question: "字".repeat(129) });
ok("ori_question 超长本地拒绝", isErr(badQuestion) && txt(badQuestion).includes("超过 128 个字符"), txt(badQuestion));
ok("超长 ori_question 不产生请求", requests.length === beforeIp);

console.log("\n【搜索：错误与重试】");
const error200 = await search({ queries: ["error200"] });
ok("HTTP 200 夹带 error 时标失败", isErr(error200), JSON.stringify(error200.result));
ok("保留上游错误信息", txt(error200).includes("mock upstream failure"), txt(error200));
ok("不误报为无结果", !txt(error200).includes("无结果（无结果不计费）"));

const rate = await search({ queries: ["rate"] });
ok("429 后自动重试成功", !isErr(rate) && txt(rate).includes("https://example.com/rate"), txt(rate));
ok("429 确实重试了一次", rateLimitHits === 2, `rateLimitHits=${rateLimitHits}`);

const badUrl = await search({ queries: ["badurl"] });
ok("丢弃非法结果 URL 并计数", txt(badUrl).includes("丢弃 1 条无效 URL"), txt(badUrl).split("\n")[0]);
ok("同批合法结果仍返回", txt(badUrl).includes("https://example.com/a"));

const empty = await search({ queries: ["empty"] });
ok("无结果标失败且计费为 0", isErr(empty) && txt(empty).includes("按 0 次成功请求计费"), txt(empty));

console.log("\n【缓存】");
const cacheFirst = await search({ queries: ["cache-me"] });
const afterFirstSearch = requests.length;
const cacheSecond = await search({ queries: ["cache-me"] });
ok("重复搜索不再请求", requests.length === afterFirstSearch);
ok("首次搜索正常计费", txt(cacheFirst).includes("1 次成功请求计费"), txt(cacheFirst).split("\n")[1]);
ok("缓存命中标 0 计费", txt(cacheSecond).includes("0 次成功请求计费") && txt(cacheSecond).includes("命中缓存"), txt(cacheSecond).split("\n")[1]);

const CACHE_URL = "https://example.com/cache";
await fetchPages({ urls: [CACHE_URL] });
const afterFirstFetch = requests.length;
const fetchCached = await fetchPages({ urls: [CACHE_URL] });
ok("重复抓取不再请求", requests.length === afterFirstFetch);
ok("缓存抓取有标记且 0 计费", txt(fetchCached).includes("（缓存）") && txt(fetchCached).includes("0 次成功抓取计费"), txt(fetchCached));

console.log("\n【图片搜索：请求、结果顺序、计费与缓存隔离】");
const imageSearch = (args, send = call) => send("tools/call", { name: "deepseek_image_search", arguments: args });
async function freshImage(label, args, send = call) {
  const before = requests.length;
  const response = await imageSearch(args, send);
  const request = requests[before];
  ok(label, !isErr(response) && requests.length === before + 1 && request?.method === "POST" &&
    request.path === "/v1/tools/search" && txt(response)?.includes("¥0.0050"));
  return { body: request?.body ?? {}, text: txt(response) ?? "", response };
}
const query = "gallery";
await search({ queries: [query], count: 10 });
const byText = await freshImage("文搜图不复用相同参数的网页搜索缓存，按一次请求计费", { query });
ok("文搜图类型与默认参数", byText.body.type === "text_to_image" && byText.body.query === query &&
  byText.body.count === 10 && byText.body.need_content === false && !("image" in byText.body));
ok("同来源页两图按上游顺序展示，允许缺失原图及空临时链接", byText.text.includes("gallery-first") &&
  byText.text.indexOf("gallery-first") < byText.text.indexOf("gallery-second") && byText.text.includes("alt-second") &&
  !/\b(?:null|undefined)\b/.test(byText.text));
ok("图片链接和来源元数据保留", ["original.jpg", "temp.jpg", "thumb.jpg", "https://example.com/gallery", "alt-first",
  "summary-first", "snippet-first", "mock-gallery", "2026-01-01"].every((part) => byText.text.includes(part)));
const beforeRepeat = requests.length;
const repeat = await imageSearch({ query });
const webRepeat = await search({ queries: [query], count: 10 });
ok("两种搜索各自命中且不重复计费", requests.length === beforeRepeat && txt(repeat).includes("¥0.0000") &&
  txt(repeat).includes("gallery-first") && txt(webRepeat).includes("T gallery") && !txt(webRepeat).includes("gallery-first"));
const url = "https://example.com/input.png";
const byUrl = await freshImage("图片 URL 与文搜图缓存隔离", { query, image: { url } });
ok("图搜图可附加 query", byUrl.body.type === "image_to_image" && byUrl.body.query === query && byUrl.body.image?.url === url);
const region = { x_min: 0.25, y_min: 0, x_max: 1, y_max: 0.75 };
const crop = await freshImage("不同裁剪区域独立请求", { query, image: { url, region } });
ok("区域透传", Object.entries(region).every(([k, v]) => crop.body.image?.region?.[k] === v));
await freshImage("不同 URL 不串缓存", { query, image: { url: "https://example.com/other.png" } });
const longText = "𠀀".repeat(10000);
const rich = await freshImage("两个文本参数各支持 10000 个 Unicode 码点", {
  query: longText, ori_question: longText, count: 50, need_content: true, localization: "2001:db8::1",
});
ok("原问题、查询、数量、正文与 IPv6 透传", rich.body.query === longText && rich.body.ori_question === longText &&
  rich.body.count === 50 && rich.body.need_content === true && rich.body.localization === "2001:db8::1");
ok("图文正文按块保序", rich.text.includes("before-picture") && rich.text.includes("inline-alt") &&
  rich.text.indexOf("before-picture") < rich.text.indexOf("https://example.com/inline.jpg") &&
  rich.text.indexOf("https://example.com/inline.jpg") < rich.text.indexOf("after-picture"));
const beforeEmpty = requests.length;
const emptyImages = await imageSearch({ query: "empty" });
await imageSearch({ query: "empty" });
ok("空结果不计费且不缓存", isErr(emptyImages) && txt(emptyImages).includes("¥0.0000") && requests.length === beforeEmpty + 2);

// 只构造签名，不读取真实图片；像素尺寸由上游验证。
const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const encoded = png.toString("base64");
for (const [format, hex] of [["JPEG", "ffd8ffe00010"], ["GIF", "474946383961"], ["WebP", "524946460400000057454250"], ["PNG", png.toString("hex")]]) {
  const base64 = Buffer.from(hex, "hex").toString("base64");
  const result = await freshImage(`${format} 签名通过，不同图片独立请求`, { image: { base64 } });
  ok(`${format} 原样透传，无 query、不回显数据`, result.body.type === "image_to_image" && !("query" in result.body) &&
    result.body.image?.base64 === base64 && !JSON.stringify(result.response).includes(base64));
}
const beforeEcho = requests.length;
const echoError = await imageSearch({ query: "error200", image: { base64: encoded } });
ok("上游错误夹带上传数据时不回显", requests.length === beforeEcho + 1 && isErr(echoError) && !JSON.stringify(echoError).includes(encoded));

console.log("\n【图片搜索：非法参数必须零请求】");
async function rejectImage(label, args, send = call) {
  const before = requests.length;
  const response = await imageSearch(args, send);
  ok(`本地拒绝：${label}`, isErr(response) && requests.length === before && !JSON.stringify(response).includes(encoded));
}
for (const [label, args] of [
  ["缺少查询和图片", {}], ["空查询", { query: "" }], ["空白查询", { query: " \t", image: { url } }],
  ["查询非字符串", { query: 1 }], ["查询超限", { query: longText + "字" }],
  ["原问题超限", { query, ori_question: longText + "字" }], ["空白原问题", { query, ori_question: "\n" }],
  ["非法 IP", { query, localization: "256.0.0.1" }], ["非布尔正文开关", { query, need_content: 1 }],
  ...[0, 51, 1.5, "5"].map((count) => [`count=${count}`, { query, count }]),
]) await rejectImage(label, args);
for (const [label, image] of [
  ["空对象", {}], ["多来源", { url, base64: encoded }], ["空来源与有效来源并存", { url, file: "" }],
  ["无效区域", { url, region: { x_min: 0.9, x_max: 0.2 } }], ["相对路径", { file: "input.png" }],
  ["非 HTTP", { url: "ftp://example.com/a" }], ["带凭据", { url: "https://u:p@example.com" }],
  ["无 host", { url: "https://" }], ["超长 URL", { url: url + "a".repeat(8192) }],
  ["空 base64", { base64: "" }], ["错误签名", { base64: "YWJj" }], ["缺少填充", { base64: encoded.slice(0, -1) }],
  ["夹带空白", { base64: encoded + "\n" }], ["data URI", { base64: `data:image/png;base64,${encoded}` }],
  ["URL-safe base64", { base64: "_9j_4AAQ" }],
]) await rejectImage(label, { query, image });

console.log("\n【图片搜索：文件上传与目录白名单】");
const root = await realpath(await mkdtemp(join(tmpdir(), "ds-mcp-image-")));
const allowed = join(root, "allowed");
const outside = join(root, "allowed-other");
const file = join(allowed, "input.png");
const fixture = (path, data) => writeFile(path, data, { flag: "wx" });
try {
  await mkdir(allowed);
  await mkdir(outside);
  await fixture(file, png);
  await fixture(join(outside, "input.png"), png);
  await fixture(join(allowed, "empty.png"), "");
  await fixture(join(allowed, "bad.png"), "not a PNG");
  const large = join(allowed, "large.png");
  await fixture(large, png);
  await truncate(large, 32 * 1024 * 1024 + 1);
  await symlink(outside, join(allowed, "link"), process.platform === "win32" ? "junction" : "dir");
  const isolated = startServer({ DEEPSEEK_ALLOWED_DIRS: allowed, DEEPSEEK_ENABLED_TOOLS: "image_search" });
  try {
    const listed = (await isolated.call("tools/list", {})).result.tools;
    ok("短名仅开启图片搜索", listed.length === 1 && listed[0].name === "deepseek_image_search");
    const upload = await freshImage("白名单内文件可上传", { image: { file }, count: 1, localization: "192.0.2.1" }, isolated.call);
    ok("文件转换为 base64，不传路径、不回显内容", upload.body.image?.base64 === encoded && upload.body.count === 1 &&
      upload.body.localization === "192.0.2.1" && !("file" in upload.body.image) && !JSON.stringify(upload.response).includes(encoded));
    for (const [label, path] of [
      ["白名单外同前缀目录", join(outside, "input.png")], ["目录链接越界", join(allowed, "link", "input.png")],
      ["文件不存在", join(allowed, "missing.png")], ["目录", allowed], ["文件超 32 MiB", large],
      ["空文件", join(allowed, "empty.png")], ["伪造扩展名", join(allowed, "bad.png")],
    ]) await rejectImage(label, { image: { file: path } }, isolated.call);
  } finally {
    isolated.stop();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log("\n【抓取：offset 续读】");
const first = await fetchPages({ urls: ["https://example.com/long"], max_chars: 800 });
const firstText = txt(first);
const hint = firstText.match(/续读用 offset: (\d+)/);
ok("截断时给出 offset", Boolean(hint), firstText.slice(-120));
const firstBody = bodyOf(firstText);
const second = await fetchPages({ urls: ["https://example.com/long"], max_chars: 800, offset: Number(hint?.[1] ?? 0) });
const secondBody = bodyOf(txt(second));
// 第一段末尾的省略号是截断标记，不属于正文。
const firstContent = firstBody.endsWith("…") ? firstBody.slice(0, -1) : firstBody;
ok("两段正文拼接等于原文", firstContent + secondBody === LONG, `first=${firstBody.length} second=${secondBody.length}`);
ok("第二次不再截断", !txt(second).includes("续读用 offset"));
ok("offset 续读命中缓存，不重复抓取",
  requests.filter((request) => request.path === "/v1/tools/fetch" && request.body.url === "https://example.com/long").length === 1);

const ellipsis = await fetchPages({ urls: ["https://example.com/ellipsis"], max_chars: 500 });
ok("正文本身以省略号结尾不误报截断", !txt(ellipsis).includes("已截断"), txt(ellipsis));

console.log("\n【抓取：预算均摊与错误路径】");
const ten = await fetchPages({ urls: TEN_URLS, max_chars: 6000 });
const tenText = txt(ten);
ok("10 个长页面全部有正文", TEN_URLS.every((url) => tenText.includes(`## ${url}`)), tenText.split("\n")[0]);
ok("没有页面因预算被整段丢弃", !tenText.includes("未显示"));
ok("按 10 次成功抓取计费", tenText.includes("按 10 次成功抓取计费"), tenText.split("\n").at(-2));

const forbidden = await fetchPages({ urls: ["https://example.com/403"] });
ok("403 标失败并保留原因", isErr(forbidden) && txt(forbidden).includes("URL access denied"), txt(forbidden));

const fetchError200 = await fetchPages({ urls: ["https://example.com/error200"] });
ok("抓取 200 夹带 error 时标失败", isErr(fetchError200) && txt(fetchError200).includes("mock fetch failure"), txt(fetchError200));

const emptyPage = await fetchPages({ urls: ["https://example.com/empty"] });
ok("空正文不计费", isErr(emptyPage) && txt(emptyPage).includes("按 0 次成功抓取计费"), txt(emptyPage));

const mixed = await fetchPages({ urls: ["https://example.com/403", "https://example.com/long"] });
ok("批内部分失败仍返回成功结果", !isErr(mixed) && txt(mixed).includes("## https://example.com/long（缓存）") && txt(mixed).includes("按 0 次成功抓取计费"), txt(mixed));

const beyond = await fetchPages({ urls: ["https://example.com/long"], offset: 999999 });
ok("offset 越界给提示而非报错", !isErr(beyond) && txt(beyond).includes("超出正文长度"), txt(beyond));

console.log("\n【sources：base64 / URL】");
const ocrCall = (args) => call("tools/call", { name: "deepseek_ocr", arguments: args });
const pdfBytes = Buffer.from("%PDF-1.4 mock", "utf8");
const pdfB64 = pdfBytes.toString("base64");
const ocrB64 = await ocrCall({ sources: [{ name: "inline.pdf", base64: pdfB64 }] });
ok("OCR base64 成功", !isErr(ocrB64) && txt(ocrB64).includes("inline.pdf"), txt(ocrB64));
const ocrUpload = requests.filter((r) => r.path === "/v1/tools/ocr").at(-1);
ok("multipart 文件名正确", ocrUpload?.name === "inline.pdf");
ok("上传字节等于 base64 解码结果", ocrUpload?.uploaded.equals(pdfBytes));

const asrB64 = await call("tools/call", { name: "deepseek_asr", arguments: { sources: [{ name: "clip.wav", base64: Buffer.from("RIFFmockwav").toString("base64") }] } });
ok("ASR base64 成功", !isErr(asrB64) && txt(asrB64).includes("mock transcript"), txt(asrB64));

const beforeInvalid = requests.filter((r) => r.path === "/v1/tools/ocr").length;
const badB64 = await ocrCall({ sources: [{ name: "a.pdf", base64: "@@@" }] });
ok("非法 base64 本地拒绝", isErr(badB64) && txt(badB64).includes("不是合法 Base64"), txt(badB64));
ok("非法 base64 不产生计费请求", requests.filter((r) => r.path === "/v1/tools/ocr").length === beforeInvalid);
const noName = await ocrCall({ sources: [{ base64: pdfB64 }] });
ok("缺 name 拒绝", isErr(noName) && txt(noName).includes("name 必需"), txt(noName));
const remote = { url: `${base}/fixture/sample.pdf` };
const bothSources = await ocrCall({ sources: [{ name: "a.pdf", base64: pdfB64, ...remote }] });
ok("base64 与 url 只能给一个", isErr(bothSources) && txt(bothSources).includes("只能提供"), txt(bothSources));

const privateUrl = await ocrCall({ sources: [{ url: `${base}/fixture/sample.pdf` }] });
ok("默认拒绝私网 URL", isErr(privateUrl) && txt(privateUrl).includes("私有/环回"), txt(privateUrl));
ok("拒绝时不下载 fixture", requests.filter((r) => r.path === "/fixture/sample.pdf").length === 0);

const mapped = await ocrCall({ sources: [{ url: remote.url.replace("127.0.0.1", "[::ffff:7f00:1]") }] });
ok("映射环回地址也被拒绝", isErr(mapped) && requests.filter((r) => r.path === "/fixture/sample.pdf").length === 0);
const notEnabled = startServer({ DEEPSEEK_SOURCE_URL_ALLOW_PRIVATE: "true" });
try {
  const before = requests.length;
  const denied = await notEnabled.call("tools/call", { name: "deepseek_ocr", arguments: { sources: [remote] } });
  ok("true 不能代替 1 开启私网", isErr(denied) && requests.length === before);
} finally {
  notEnabled.stop();
}

const sourceRoot = await realpath(await mkdtemp(join(tmpdir(), "ds-mcp-source-")));
const urlServer = startServer({ DEEPSEEK_SOURCE_URL_ALLOW_PRIVATE: "1", DEEPSEEK_ALLOWED_DIRS: sourceRoot });
async function submit(tool, args) {
  const before = requests.length;
  const result = await urlServer.call("tools/call", { name: `deepseek_${tool}`, arguments: args });
  const sent = requests.slice(before);
  return { result, uploads: sent.filter((r) => r.path.startsWith("/v1/")), downloads: sent.filter((r) => r.path.startsWith("/fixture/")) };
}
try {
  const pdf = join(sourceRoot, "local.pdf");
  const wav = join(sourceRoot, "local.wav");
  await fixture(pdf, pdfBytes);
  await fixture(wav, wavBytes);
  const inline = { name: "data.pdf", base64: `data:application/pdf;base64,${pdfB64}` };
  for (const [tool, path, bytes] of [["ocr", pdf, pdfBytes], ["asr", wav, wavBytes]]) {
    const { result, uploads, downloads } = await submit(tool, { file: path });
    ok(`${tool} 本地 file 原样上传`, !isErr(result) && downloads.length === 0 && uploads.length === 1 &&
      uploads[0].path === `/v1/tools/${tool}` && uploads[0].uploaded.equals(bytes));
  }
  const five = await submit("ocr", { files: [pdf], sources: [inline, remote, { ...inline, name: "b.pdf" }, { ...inline, name: "c.pdf" }] });
  ok("混合 5 项分别上传，URL 取末段文件名且仅下载一次", !isErr(five.result) && txt(five.result).includes("sample.pdf") &&
    five.downloads.length === 1 && five.downloads[0].path === "/fixture/sample.pdf" && five.uploads.length === 5 &&
    ["local.pdf", "data.pdf", "sample.pdf", "b.pdf", "c.pdf"].every((name) => five.uploads.some((r) =>
      r.name === name && r.uploaded.equals(name === "sample.pdf" ? remotePdf : pdfBytes))));

  for (const [label, args, tool = "ocr"] of [
    ["file 与 files 并存", { file: pdf, files: [pdf] }], ["空 files", { files: [], sources: [remote] }],
    ["空 file", { file: " ", sources: [remote] }], ["非法 files 项", { files: [pdf, null], sources: [remote] }],
    ["空 sources", { file: pdf, sources: [] }], ["非数组 sources", { file: pdf, sources: remote }],
    ["混合 6 项", { file: pdf, sources: [remote, inline, inline, inline, inline] }],
    ["ASR 合计 2 项", { file: wav, sources: [{ url: `${base}/fixture/retry.wav` }] }, "asr"],
    ["后项 Base64 非法", { sources: [remote, { name: "bad.pdf", base64: "@@@@" }] }],
    ["后项扩展名非法", { sources: [remote, { ...remote, name: "bad.exe" }] }],
    ["后项 URL 非法", { sources: [remote, { url: "not-a-url" }] }],
    ["空字段仍然冲突", { sources: [{ ...remote, base64: "" }] }],
  ]) {
    const { result, uploads, downloads } = await submit(tool, args);
    ok(`${label}：不下载也不上传`, isErr(result) && downloads.length === 0 && uploads.length === 0);
  }
  const three = await submit("ocr", { file: pdf, sources: [{ url: `${base}/fixture/3.pdf` }] });
  ok("单本地路径与三跳相对重定向可混用", !isErr(three.result) && three.downloads.length === 4 &&
    three.uploads.length === 2 && three.uploads.some((r) => r.uploaded.equals(remotePdf)));
  for (const [path, hits, tool = "ocr"] of [["4.pdf", 4], ["unsafe.pdf", 1], ["empty.pdf", 1], ["partial.pdf", 1], ["missing.pdf", 1], ["large.wav", 1, "asr"]]) {
    const source = { url: `${base}/fixture/${path}?token=private-marker` };
    const { result, uploads, downloads } = await submit(tool, { sources: tool === "ocr" ? [inline, source] : [source] });
    ok(`${path} 下载失败：整批零上传、错误不带凭据`, isErr(result) && uploads.length === 0 && downloads.length === hits &&
      !JSON.stringify(result).includes("private-marker"));
  }
  const retry = await submit("asr", { sources: [{ url: `${base}/fixture/retry.wav` }] });
  ok("ASR 429 重传相同字节，不重复下载", !isErr(retry.result) && txt(retry.result).includes("mock transcript") &&
    retry.downloads.length === 1 && retry.uploads.length === 2 && retry.uploads.every((r) => r.name === "retry.wav" && r.uploaded.equals(wavBytes)));
  ok("下载及每次跳转均不携带 API 凭据", requests.filter((r) => r.path.startsWith("/fixture/")).every((r) =>
    r.method === "GET" && !r.headers.authorization && !JSON.stringify(r.headers).includes("test-key")));
} finally {
  urlServer.stop();
  await rm(sourceRoot, { recursive: true, force: true });
}

console.log("\n【TTS 输出路径】");
const ttsPath = join(tmpdir(), `ds-mcp-tts-${Date.now()}.wav`);
const tts = await call("tools/call", { name: "deepseek_tts", arguments: { text: "hello", output_path: ttsPath } });
ok("自定义 output_path 成功", !isErr(tts) && txt(tts).includes(ttsPath), txt(tts));
ok("音频文件已写入", (await stat(ttsPath)).size === 64);
const ttsRequestsBefore = requests.filter((request) => request.path === "/v1/tools/tts").length;
const ttsAgain = await call("tools/call", { name: "deepseek_tts", arguments: { text: "hello", output_path: ttsPath } });
ok("拒绝覆盖已存在文件", isErr(ttsAgain) && txt(ttsAgain).includes("已存在"), txt(ttsAgain));
ok("路径冲突时不发计费请求", requests.filter((request) => request.path === "/v1/tools/tts").length === ttsRequestsBefore);
const ttsBadExt = await call("tools/call", { name: "deepseek_tts", arguments: { text: "hello", output_path: join(tmpdir(), "ds-mcp-bad.mp3") } });
ok("拒绝扩展名不匹配", isErr(ttsBadExt) && txt(ttsBadExt).includes("扩展名"), txt(ttsBadExt));
await rm(ttsPath, { force: true });

stop();

console.log("\n【缺少 API Key：只报一次错】");
const noKey = startServer({ DEEPSEEK_API_KEY: "" });
await noKey.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mock", version: "1" } });
const beforeKey = requests.length;
const noKeyCall = await noKey.call("tools/call", { name: "deepseek_search", arguments: { queries: ["a", "b"] } });
const noKeyText = txt(noKeyCall);
ok("缺 Key 时标失败", isErr(noKeyCall));
ok("只出现一次 Key 错误", (noKeyText.match(/API Key 不可用/g) ?? []).length === 1, noKeyText);
ok("缺 Key 时不发请求", requests.length === beforeKey);
noKey.stop();

console.log("\n【不读取供应商配置】");
const providerConfigPath = join(tmpdir(), `ds-mcp-provider-${Date.now()}.json`);
await writeFile(providerConfigPath, JSON.stringify({
  config: {
    providerConfigRules: {
      providerRules: [
        {
          config: {
            api: { baseUrl: "https://api.deepseek.com" },
            access: { apiKey: "key-from-provider-config" },
          },
        },
      ],
    },
  },
}), { flag: "wx" });
const providerOnly = startServer({ DEEPSEEK_API_KEY: "", DEEPSEEK_PROVIDER_CONFIG: providerConfigPath });
await providerOnly.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mock", version: "1" } });
const beforeProvider = requests.length;
const providerCall = await providerOnly.call("tools/call", { name: "deepseek_search", arguments: { queries: ["stale"] } });
ok("只有 provider 配置时仍报 Key 缺失", isErr(providerCall) && txt(providerCall).includes("API Key 不可用"), txt(providerCall));
ok("不读取 provider 配置中的 Key", requests.length === beforeProvider);
providerOnly.stop();
await rm(providerConfigPath, { force: true });

console.log("\n【工具启停】");
const limited = startServer({ DEEPSEEK_ENABLED_TOOLS: "search" });
const limitedInit = await limited.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mock", version: "1" } });
ok("instructions 只描述启用的工具", !String(limitedInit.result.instructions).includes("deepseek_fetch"), limitedInit.result.instructions);
const limitedTools = (await limited.call("tools/list", {})).result.tools;
ok("白名单只暴露已启用工具",
  limitedTools.length === 1 && limitedTools[0].name === "deepseek_search",
  limitedTools.map((tool) => tool.name).join(","));
const beforeDisabled = requests.length;
const disabledCall = await limited.call("tools/call", { name: "deepseek_fetch", arguments: { urls: ["https://example.com/long"] } });
ok("调用被禁用工具返回明确错误", isErr(disabledCall) && txt(disabledCall).includes("DEEPSEEK_ENABLED_TOOLS"), txt(disabledCall));
await rejectImage("只启用 search 时禁止图片搜索", { query: "disabled" }, limited.call);
ok("被禁用工具不产生 API 请求", requests.length === beforeDisabled);
const enabledSearch = await limited.call("tools/call", { name: "deepseek_search", arguments: { queries: ["limited"] } });
ok("白名单内工具仍可用", !isErr(enabledSearch) && txt(enabledSearch).includes("https://example.com/limited"), txt(enabledSearch));
limited.stop();

server.close();

console.log("\n【CLI】");
const cliEnv = { ...process.env, DEEPSEEK_API_KEY: "test-key" };
const versionOut = await execFileAsync(process.execPath, [serverPath, "--version"], { env: cliEnv });
ok("--version 输出版本", versionOut.stdout.includes("deepseek-tool-apis-mcp 1.1.0"), versionOut.stdout.trim());
const helpOut = await execFileAsync(process.execPath, [serverPath, "--help"], { env: cliEnv });
ok("--help 列出缓存变量", helpOut.stdout.includes("DEEPSEEK_SEARCH_CACHE_TTL_MS"));
const checkOut = await execFileAsync(process.execPath, [serverPath, "--check"], { env: cliEnv });
ok("--check 报告 key 已配置", checkOut.stdout.includes("api_key: 已配置"), checkOut.stdout);
try {
  await execFileAsync(process.execPath, [serverPath, "--check"], {
    env: { ...cliEnv, DEEPSEEK_API_KEY: "" },
  });
  fails.push("--check 缺 Key 应退出 1");
  console.log("  ✗ --check 缺 Key 应退出 1 — 实际退出 0");
} catch (error) {
  ok("--check 缺 Key 退出 1 并提示缺失", error.code === 1 && String(error.stdout).includes("缺失"), `code=${error.code}`);
}

const enabledCheck = await execFileAsync(process.execPath, [serverPath, "--check"], {
  env: { ...cliEnv, DEEPSEEK_ENABLED_TOOLS: "search,fetch" },
});
ok("--check 报告启用的工具", enabledCheck.stdout.includes("enabled_tools: search,fetch"), enabledCheck.stdout);
try {
  await execFileAsync(process.execPath, [serverPath, "--check"], {
    env: { ...cliEnv, DEEPSEEK_ENABLED_TOOLS: "serch" },
  });
  fails.push("未知工具名应启动失败");
  console.log("  ✗ 未知工具名应启动失败 — 实际退出 0");
} catch (error) {
  ok("未知工具名启动失败并列出可选值",
    error.code === 1 && String(error.stderr).includes("未知工具") && String(error.stderr).includes("search"),
    `code=${error.code} stderr=${String(error.stderr).trim()}`);
}

console.log(`\n结果：${pass} 通过 / ${fails.length} 失败`);
if (fails.length > 0) {
  console.log("失败项：", fails.join("、"));
  process.exitCode = 1;
}
