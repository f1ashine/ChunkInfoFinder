import cheerio from 'cheerio';
import { parse } from '@babel/parser';
import * as types from "@babel/types";
import generator from '@babel/generator';
import traverse from '@babel/traverse';
import { URL } from 'url';
import { SingleBar } from 'cli-progress';
import pLimit from "p-limit";
import path from 'path';
import fs from 'fs';
import { Scanner } from './scanner';
import { Api, SensitiveInfo } from './entities';
import { getContent, Downloader } from './net_tool';
import { getRealPath, createDirectory, formatPath, getFileNamesFromDir, uniqueByPath } from './utils';
import log4js from './log4js.config';
import { SimpleSimHash } from './simhash';

interface ChunkPatterns {
    fileType: {
        js: RegExp;
        chunkJs: RegExp;
        css: RegExp;
        chunkCss: RegExp;
    };
    chunks: {
        numeric: RegExp;
        named: RegExp;
    };
}

interface PositionObject {
    [key: string]: number | undefined;
}

const logger = log4js.getLogger();
const pattern = /(?<!path:\s?)("|')(?!\?)(?:\/?[-@\d\w.]+\/){1,10}[-\w.?=]+\/?\1/g; // 提取出所有路径
const pattern2 = /(?<!path:\s?)('|")(?:\/[-@\d\w.?=]+)\/?\1/g;  // 提取出 只有一个 / 的路径
let { blockedNameEntries, blockedPaths } = (()=>{
    const blacklistPath = [
        path.join(getRealPath(), "blacklist.json"),
        path.join(process.cwd(), "blacklist.json"),
        path.join(process.cwd(), "dist", "blacklist.json")
    ].find(item => fs.existsSync(item));
    if (!blacklistPath) throw new Error("blacklist.json不存在");
    let content = JSON.parse(fs.readFileSync(blacklistPath, { encoding: "utf-8" }));
    // 黑名单保持完整条目的 token 序列，不再把 chunk-libs 拆成独立的 chunk。
    // 否则所有 chunk-*.js / chunk.app.*.js 业务包都会被跳过，导致 API 提取为 0。
    const entries: string[][] = [];
    for (const raw of content.fileNames) {
        const entry = String(raw).toLowerCase().replace(/\.js$/, '').replace(/^[-_.]+/, '');
        const parts = entry.split(/[-_.]+/).filter(Boolean);
        if (parts.length > 0) entries.push(parts);
    }
    return {
        blockedNameEntries: entries,
        blockedPaths: content.paths.map(escapeRegExp).join('|')
    }
})();

/**
 * 判断 js 链接是否命中库文件黑名单。
 * 文件名按 . _ - 切段后，黑名单条目必须作为连续 token 序列命中。
 * 例如 chunk-libs 命中 chunk-libs.hash.js，但不会命中 chunk-093492de.js / chunk.app.js。
 * vendor 额外兼容 vendors。
 */
function isBlockedLibrary(link: string): boolean {
    try {
        const pathPart = link.startsWith('//') || link.startsWith('http') ? new URL(link.startsWith('//') ? 'http:' + link : link).pathname : link.split('?')[0];
        const base = pathPart.split('/').pop() || '';
        const name = base.replace(/\.(js|mjs|cjs)(\?.*)?$/i, '').toLowerCase();
        if (!name) return false;
        const tokens = name.split(/[._-]+/).filter(Boolean);
        return blockedNameEntries.some(entry => containsTokenSequence(tokens, entry));
    } catch {
        return false;
    }
}

function normalizeApiCandidate(raw: string): string | null {
    let value = raw.trim();
    if (!value) return null;
    if (/^https?:\/\//i.test(value)) {
        try {
            value = new URL(value).pathname;
        } catch {
            return null;
        }
    }
    value = value.replace(/[?#].*$/, '').trim();
    if (!value.includes('/') || value.length < 2 || value.length > 180 || /\s/.test(value)) return null;
    if (!/^[A-Za-z0-9_./%=&+-]+$/.test(value)) return null;
    const parts = value.replace(/^\/+/, '').split('/').filter(Boolean);
    if (parts.length === 0 || !/[A-Za-z]/.test(value)) return null;
    if (parts.length <= 2 && /^(text|image|video|audio|application|multipart|font)$/i.test(parts[0])) return null;
    if (/\.(png|jpe?g|gif|svg|css|less|scss|woff2?|ttf|mp[34]|ico|map)$/i.test(value)) return null;
    return value.startsWith('/') ? value : '/' + value;
}

function containsTokenSequence(tokens: string[], entry: string[]): boolean {
    if (entry.length === 0 || entry.length > tokens.length) return false;
    for (let i = 0; i <= tokens.length - entry.length; i++) {
        let matched = true;
        for (let j = 0; j < entry.length; j++) {
            const token = tokens[i + j];
            const want = entry[j];
            if (token === want || token === want + 's') continue;
            matched = false;
            break;
        }
        if (matched) return true;
    }
    return false;
}
const datePattern = /\/(\d{4}\/\d{1,2}\/\d{1,2}|\d{1,2}\/\d{1,2}\/\d{4})/g;
blockedPaths = new RegExp(`${datePattern.source}|${blockedPaths}`, 'i');
const SENSITIVE_PATTERNS = {
    "Accesskey": /(?:accesskey(?:id|secret)|access[-_]?key)\s*[:=]\s*['"]?([0-9a-f\-_=]{6,128})['"]?/gi,
    "ChinesePhoneNumber": /(?<!\d)((?:\+86|0086)?1[3-9]\d{9})(?!\d)/g,
    "IdNumber": /(?<!\d)(?!0{6,}|1{6,})([1-6]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dxX])(?!\d)/g,
    "Password": /(?:['"]?[\w]{0,10}p(?:ass|wd|asswd|assword)[\w]{0,10}['"]?)\s*[:=]\s*(?:(['"])(.*?)\1|([^&"'=\s;,]+))/gi,
    "IntranetIpAddress": /(?<!\d)(?:127\.0\.0\.1|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})(?!\d)/g,
    "MD5": /\b(?!\d{32}\b)[a-fA-F0-9]{32}\b/g, // 可能是默认密码的hash，排除掉32位相同字符的情况
    "Email": /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,6})/g
}

const STATIC_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.bmp', '.ico', 
    '.woff', '.woff2', '.ttf', 
    '.mp4', '.mp3', 
    '.tsx', '.scss', '.ts', '.vue', '.ejs', '.css', '.less'
]);
const JS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

function resolveUrl(reference: string, baseUrl: string): string | null {
    try {
        const url = new URL(reference, baseUrl);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        url.hash = '';
        return url.href;
    } catch {
        return null;
    }
}

function isJavaScriptReference(reference: string): boolean {
    if (/^(?:data|blob|javascript):/i.test(reference)) return false;
    try {
        return JS_EXTENSIONS.has(path.extname(new URL(reference, 'http://localhost').pathname).toLowerCase());
    } catch {
        return false;
    }
}
const chunkPatterns: ChunkPatterns = {
    fileType: {
        js: /\}\s*\[\s*[A-Za-z_$][\w$]*\s*\]\s*\+\s*["']\.js["']/,
        chunkJs: /\}\s*\[\s*[A-Za-z_$][\w$]*\s*\]\s*\+\s*["']\.chunk\.js["']/,
        css: /\}\s*\[\s*[A-Za-z_$][\w$]*\s*\]\s*\+\s*["']\.css["']/,
        chunkCss: /\}\s*\[\s*[A-Za-z_$][\w$]*\s*\]\s*\+\s*["']\.chunk\.css["']/
    },
    chunks: {
        numeric: /\d{1,10}\s*:\s*"[0-9a-z]{8,20}"/g,
        named: /(?:"chunk-[\d\w]{8}"|\w+)\s*:\s*"[\d\w]{8}"/g
    }
};

class Site {
    private url: string;
    private basheURL: string;
    private jsLinks: Set<string>;
    private paths: Api[];
    private need2ScanFiles: Set<string>;
    private packType: number;
    private headers: Record<string, string>;
    private limitCount: number;
    private dirPath: string;
    private pageBaseUrl: string;
    private fileUrlMap: Map<string, string> = new Map(); // 已下载文件名 -> 原始 URL，用于按各自目录解析 chunk 相对路径
    private progressBar: SingleBar;
    private completeCount: number;
    private needVerifyApi: boolean = true;
    private outputHtml: boolean;
    private sensitiveInfo: SensitiveInfo[];
    private mainPageSimHash: number = 0;

    constructor(url: string, basheURL: string = '', headers: Record<string, string> = {}, limitCount: number = 5, needVerifyApi: boolean = true, outputHtml: boolean = true) {
        this.url = url.length > 0 ? (url.endsWith('/') ? url.slice(0, -1) : url) : url;
        this.basheURL = basheURL.startsWith('/') ? basheURL.slice(1) : basheURL;
        this.jsLinks = new Set();
        this.paths = [];
        this.sensitiveInfo = [];
        this.need2ScanFiles = new Set();
        this.packType = 0; // 0: 未使用打包，1: webpack/rollup 2: vite
        this.headers = headers;
        this.limitCount = limitCount;
        this.needVerifyApi = needVerifyApi;
        this.outputHtml = outputHtml;
        this.pageBaseUrl = this.url;
        
        const dirPath = this.url ? createDirectory(this.url) : '';
        if (dirPath) {
            this.dirPath = dirPath;
        } else {
            this.dirPath = path.join(process.cwd(), 'default_output');
        }
        
        this.progressBar = new SingleBar({
            format: 'JS 文件扫描进度： |{bar}| {percentage}% || {value}/{total} Files',
            barCompleteChar: '\u2588',
            barIncompleteChar: '\u2591',
            hideCursor: true,
            clearOnComplete: false,
            stopOnComplete: true,
            noTTYOutput: false 
        });
        
        this.completeCount = 0;
    }
    
    async loadMainPage(): Promise<void> {
        logger.info(`[+] 创建文件目录：${this.dirPath}， 相关文件都将保存在该目录下...`);
        logger.info("[+] 开始解析js");
        
        // 先处理首页的js
        const content = await getContent(this.url, this.headers);
        if(content === undefined || content.data.length === 0){
            logger.info(`[-] ${this.url} 不存在html内容，请自行验证！`);
            return;
        } 
        
        if(/<script\b[^>]*\btype\s*=\s*["']module["'][^>]*>/i.test(content.data) ||
            /<link\b[^>]*\brel\s*=\s*["'][^"']*modulepreload[^"']*["'][^>]*>/i.test(content.data)) {
            this.packType = 2;
            logger.info("[+] 通过特征判断确认前端使用了vite打包");
        }
        else if(this.hasPackedMark(content.data)){
            this.packType = 1;
            logger.info("[+] 通过特征判断确认前端使用了chunk分包");
        }
        
        this.mainPageSimHash = SimpleSimHash.compute(content.data);
        this.getJSLinks(content.data);
        
        if(this.jsLinks.size === 0 && this.paths.length === 0){// 未解析到js 链接
            logger.error("[-] 未识别到JS链接或未识别到API！");
            return;
        }
        
        // 下载首页的js文件
        await this.downloadJSFiles();
        logger.info('[+] JS文件下载完成！');
        
        // 迭代发现并下载依赖的 js 文件，直到没有新文件
        await this.discoverAndDownload();
        // 提取api并扫描验证
        await this.scanFiles();
        if(this.paths.length > 0){
            if(this.needVerifyApi){
                await this.verfiyApi();
            }
        } else {
            logger.info("[-] 从js文件中未提取到API path！");
        }
        this.output2Html();
    }

    private output2Html(): void {
        if (!this.outputHtml) {
            logger.info('[+] 已跳过HTML报告输出，文本和JSON结果已保留。');
            return;
        }
         try {
            const templatePath = path.join(process.cwd(), "show.html");
            let htmlContent = fs.readFileSync(templatePath, { encoding: "utf-8" });
            const showResultHtml = path.join(this.dirPath, 'result', 'showResult.html');
            const apiJsonPath  = path.join(this.dirPath, 'result', "result.json");
            const sensitiveInfoJsonPath  = path.join(this.dirPath, 'result', "sensitive_info.json");
            if (fs.existsSync(sensitiveInfoJsonPath)) {
                const jsonContent = fs.readFileSync(sensitiveInfoJsonPath, { encoding: "utf-8" });
                htmlContent = htmlContent.replace(
                    'const sensitiveInfoResult = []', 
                    'const sensitiveInfoResult = ' + jsonContent
                );
            } else {
                logger.error(`${sensitiveInfoJsonPath}文件不存在`);
            }
            if(this.needVerifyApi && this.url.length > 0){ // 不扫描验证API时只输出敏感信息
                if (fs.existsSync(apiJsonPath)) {
                    const jsonContent = fs.readFileSync(apiJsonPath, { encoding: "utf-8" });
                    const _url = new URL(this.url);
                    const fullUrl = _url.protocol + "//" + _url.host + (this.basheURL && this.basheURL.length > 0 ? ('/' + this.basheURL) : '');
                    htmlContent = htmlContent.replace('const url = ""', `const url = "${fullUrl}"`);
                    htmlContent = htmlContent.replace(
                        'const apiScanResult = []', 
                        'const apiScanResult = ' + jsonContent
                    );
                } else {
                    logger.error(`${apiJsonPath}文件不存在`);
                }
            }
            fs.writeFileSync(showResultHtml, htmlContent, {encoding: "utf-8"});
            logger.info(`[+] 请打开文件 ${showResultHtml}查看扫描结果！`);
            console.timeEnd("程序运行耗时");
        } catch (err: any) {
            logger.error(`${err.message}`);
        }
    }

    async buildScanTask(dirPath: String): Promise<void> {
        this.dirPath = dirPath.toString();
        this.need2ScanFiles = new Set(getFileNamesFromDir(this.dirPath));
        await this.scanFiles();
        console.timeEnd("程序运行耗时");
    }

    private async verfiyApi(): Promise<void> {
        const _url = new URL(this.url);
        const scanner = new Scanner(_url.protocol + "//" + _url.host, this.basheURL, this.paths, this.headers, this.limitCount, this.mainPageSimHash);
        const paths = await scanner.startScan();
        const resultDir = path.join(this.dirPath, 'result');
        
        // 确保result目录存在
        if (!fs.existsSync(resultDir)) {
            fs.mkdirSync(resultDir, { recursive: true });
        }
        
        return new Promise((resolve, reject) => {
            const stream = fs.createWriteStream(path.join(resultDir, 'result.json'), { flags: 'w' });
            stream.write('[' + paths.map((item: Api) => item.toString()).join(',') + ']');
            stream.on('finish', () => resolve());
            stream.on('error', reject);
            stream.end();
        });
    }

    private async downloadJSFiles(): Promise<void> {
        const links = Array.from(this.jsLinks)
            .filter(item => !isBlockedLibrary(item))
            .map(item => this.resolveLink(item))
            .filter((item): item is string => item !== null);
        this.jsLinks.clear();
        // 记录文件名与 URL 的映射，供 chunk 相对路径解析使用
        links.forEach(link => {
            try {
                const fileName = new URL(link).pathname.replace(/\//g, '_').slice(1);
                this.fileUrlMap.set(fileName, link);
            } catch { /* 忽略非法 URL */ }
        });
        const downloader = new Downloader(this.mainPageSimHash);
        const result = await downloader.downloadAll(links, this.headers, this.dirPath, this.limitCount);
        
        result.forEach(file => this.need2ScanFiles.add(file));
    }

    /**
     * 把 script src 解析成可请求的绝对 URL。
     * //cdn.example/a.js 是协议相对地址，不能拼到站点路径后面。
     */
    private resolveLink(item: string): string | null {
        return resolveUrl(item, this.pageBaseUrl);
    }

    /**
     * 判断链接对应的文件是否已经下载过
     */
    private isAlreadyDownloaded(link: string): boolean {
        try {
            const fileName = new URL(link, this.url || undefined).pathname.replace(/\//g, '_').slice(1);
            return this.need2ScanFiles.has(fileName);
        } catch {
            return false;
        }
    }

    /**
     * 迭代发现并下载依赖的 js 文件，直到没有新文件或达到轮次上限：
     * - webpack：从已下载文件中提取 chunk 文件名，按该文件自身 URL 的目录拼接（支持跨域 CDN）
     * - vite：从已下载文件中提取 js 引用路径，相对路径基于引用文件所在目录解析
     */
    private async discoverAndDownload(): Promise<void> {
        for (let round = 0; round < 10; round++) {
            const newLinks = new Set<string>();
            for (const item of this.need2ScanFiles) {
                const fileUrl = this.fileUrlMap.get(item);
                if (!fileUrl) continue;
                let content: string;
                try {
                    content = fs.readFileSync(path.join(this.dirPath, item), { encoding: "utf-8" });
                } catch {
                    continue;
                }
                const chunkLinks = this.getChunkLinks(content);
                chunkLinks.forEach(link => {
                    const resolved = resolveUrl(link, fileUrl);
                    if (resolved) newLinks.add(resolved);
                });
                this.getViteLinks(content).forEach(link => {
                    const resolved = resolveUrl(link, fileUrl);
                    if (resolved) newLinks.add(resolved);
                });
            }
            const toDownload = [...newLinks].filter(l => !this.isAlreadyDownloaded(l));
            if (toDownload.length === 0) break;
            logger.info(`[+] 第 ${round + 1} 轮发现 ${toDownload.length} 个新的js依赖文件...`);
            toDownload.forEach(l => this.jsLinks.add(l));
            const before = this.need2ScanFiles.size;
            await this.downloadJSFiles();
            if (this.need2ScanFiles.size === before) break; // 没有新文件下载成功，终止
        }
        logger.info('[+] JS依赖文件迭代下载完成！');
    }

    /**
     * 筛选出js chunks 的文件名数组
     */
    private getChunkLinks(content: string): string[] {
        try {
            if (!/(?:webpackJsonp|webpackChunk|__webpack_require__|\.u\s*=)/.test(content)) return [];

            const publicPathMatch = /(?:\.p\s*=|\[["']p["']\]\s*=)\s*(["'])(.*?)\1/.exec(content);
            const detectedPublicPath = publicPathMatch?.[2] || '';
            const publicPath = detectedPublicPath === 'auto' ? '' : detectedPublicPath;
            const prefixMatch = /\.p\s*\+\s*(["'])(.*?)\1/.exec(content);
            const runtimePrefixMatch = /(?:\.u|\[["']u["']\])\s*=\s*(?:function\s*\([^)]*\)\s*\{|(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)\s*(?:return\s*)?(["'])(.*?)\1\s*\+/.exec(content);
            const filePrefix = prefixMatch?.[2] || runtimePrefixMatch?.[2] || '';

            // 获取各类型文件的位置
            const positions: PositionObject = {
                js: chunkPatterns.fileType.js.exec(content)?.index,
                chunkJs: chunkPatterns.fileType.chunkJs.exec(content)?.index,
                css: chunkPatterns.fileType.css.exec(content)?.index,
                chunkCss: chunkPatterns.fileType.chunkCss.exec(content)?.index
            };

            // 找到最早的JS文件定义位置
            const jsPositions = [positions.js, positions.chunkJs].filter(pos => pos !== undefined);
            if(jsPositions.length === 0) {
                return this.extractConcatChunks(content).map(file => publicPath + file);
            }
            const jsPosition = Math.min(...jsPositions as number[]);

            // 找到最早的CSS文件定义位置
            const cssPositions = [positions.css, positions.chunkCss].filter(pos => pos !== undefined);
            const cssPosition = cssPositions.length > 0 ? Math.min(...cssPositions as number[]) : undefined;

            if (cssPosition !== undefined) {
                content = cssPosition < jsPosition
                    ? content.slice(cssPosition, jsPosition)
                    : content.slice(0, jsPosition);
            }

            const suffix = positions.chunkJs !== undefined ? "chunk.js" : "js";
            let chunkFiles = this.extractNumericChunks(content, chunkPatterns.chunks.numeric, suffix);
            if (chunkFiles.length === 0) {
                chunkFiles = this.extractNamedChunks(content, chunkPatterns.chunks.named, suffix);
            }
            if (chunkFiles.length === 0) {
                const concatFiles = this.extractConcatChunks(content);
                if (concatFiles.length > 0) return concatFiles.map(file => publicPath + file);
            }
            return chunkFiles.map(file => publicPath + filePrefix + file);
        } catch (error: any) {
            logger.error(`[-] 解析webpack chunks失败: ${error.message}`);
            return [];
        }
    }

    private getViteLinks(content: string): string[] {
        const ast = this.parseToAst(content);
        if (!ast) return [];
        const links = new Set<string>();
        const addSource = (source: any) => {
            if (types.isStringLiteral(source) && isJavaScriptReference(source.value)) links.add(source.value);
        };
        traverse(ast, {
            ImportDeclaration(p: any) {
                addSource(p.node.source);
            },
            ExportNamedDeclaration(p: any) {
                if (p.node.source) addSource(p.node.source);
            },
            ExportAllDeclaration(p: any) {
                addSource(p.node.source);
            },
            CallExpression(p: any) {
                const callee = p.node.callee;
                if ((types.isImport(callee) || types.isIdentifier(callee, { name: 'import' })) && p.node.arguments.length > 0) {
                    addSource(p.node.arguments[0]);
                }
            },
            NewExpression(p: any) {
                if (types.isIdentifier(p.node.callee, { name: 'URL' }) && p.node.arguments.length > 0) {
                    addSource(p.node.arguments[0]);
                }
            }
        });
        return [...links];
    }

    /**
     * 从HTML中获取js链接 <script src="">
     * @param content 
     */
    private getJSLinks(content: string): void {
        // 不用 xmlMode：它会改写内联 script 里的引号，导致 webpack chunk 模板和 API 字符串解析失败
        const $ = cheerio.load(content);
        const baseHref = $('base[href]').first().attr('href');
        if (baseHref) this.pageBaseUrl = resolveUrl(baseHref, this.url) || this.pageBaseUrl;

        let runtimeLink = '';
        $('script[src]').each((i: number, elem: any) => {
            const link = elem.attribs.src;
            if (link !== undefined && !isBlockedLibrary(link)) this.jsLinks.add(link);
            if (link && !/^(?:https?:)?\/\//i.test(link)) runtimeLink = link;
        });
        $('link[rel~="modulepreload"][href], link[rel~="preload"][as="script"][href]').each((i: number, elem: any) => {
            const link = elem.attribs.href;
            if (link && !isBlockedLibrary(link)) this.jsLinks.add(link);
        });

        $('script:not([src])').each((i: number, elem: any) => {
            const text = $(elem).first().html() || '';
            const baseUrl = runtimeLink ? this.resolveLink(runtimeLink) || this.pageBaseUrl : this.pageBaseUrl;
            this.getChunkLinks(text).forEach(link => {
                const resolved = resolveUrl(link, baseUrl);
                if (resolved) this.jsLinks.add(resolved);
            });
            this.getViteLinks(text).forEach(link => {
                const resolved = resolveUrl(link, this.pageBaseUrl);
                if (resolved) this.jsLinks.add(resolved);
            });
            this.scanPath(text).forEach(api => this.paths.push(api));
            this.scanSensitiveInfo(text, "DefaultPage").forEach(info => this.sensitiveInfo.push(info));
        });
    }

    private scanSensitiveInfo(content: string, fileName: string): SensitiveInfo[] {
        let sensitiveInfo: SensitiveInfo[] = [];
        for (const [category, pattern] of Object.entries(SENSITIVE_PATTERNS)) {
            const info = this.highlightRegexMatches(content, category, pattern, fileName);
            sensitiveInfo.push(...info);
        }
        return sensitiveInfo;
    }

    private highlightRegexMatches(text: string, category: string, regex: RegExp, fileName: string, contextLength = 100): SensitiveInfo[] {
        const results: SensitiveInfo[] = [];
        const lines = text.split('\n');
        const lineStartPositions = this.calculateLineStartPositions(lines);
        const globalRegex = regex.global ? regex : new RegExp(regex.source, regex.flags + 'g');
        
        let match;
        while ((match = globalRegex.exec(text)) !== null) {
            const matchIndex = match.index;
            const matchText = match[0];
            const lineNumber = this.findLineNumber(matchIndex, lineStartPositions);
            const lineText = lines[lineNumber - 1];
            const matchInLineIndex = matchIndex - lineStartPositions[lineNumber - 1];
            
            // 计算上下文
            const startContext = Math.max(0, matchInLineIndex - contextLength);
            const endContext = Math.min(lineText.length, matchInLineIndex + matchText.length + contextLength);
            const context = lineText.substring(startContext, endContext);
            
            // 高亮匹配的部分（在上下文中）
            const highlightedMatchStart = matchInLineIndex - startContext;
            const highlightedMatchEnd = highlightedMatchStart + matchText.length;
            
            const beforeMatch = context.substring(0, highlightedMatchStart);
            const matchedPart = context.substring(highlightedMatchStart, highlightedMatchEnd);
            const afterMatch = context.substring(highlightedMatchEnd);
            const highlightedContext = `${beforeMatch}§${matchedPart}§${afterMatch}`;
            results.push(new SensitiveInfo(fileName, category, matchText, lineNumber, highlightedContext));
        }
        return results;
    }
    /**
     * 从js文件中提取出api path
     */
    private scanPath(content: string, fileName?: string): Api[] {
        const ast = this.parseToAst(content);
        const moduleIds = ast ? this.collectModuleIds(ast) : new Set<string>();
        const code = ast ? this.foldAst(content, ast) : content;
        let paths = [...code.matchAll(pattern)].map(item => formatPath(item[0].slice(1, -1))); // 从js文件中正则提取出 path
        paths = paths.concat([...code.matchAll(pattern2)].map(item => formatPath(item[0].slice(1, -1))));
        if(ast){
            // 从 AST 中提取 baseUrl 类成员属性与字符串拼接形式的 API，例如 get getOrderUrl(){return this.baseUrl+"test-gift?id="}
            paths = paths.concat(this.extractAstConcatPaths(ast));
            // axios/http.get("/api/xx") 以及模板字符串中的静态路径
            paths = paths.concat(this.extractRequestCallPaths(ast));
        }
        paths = [...new Set(paths)];
        // 去掉静态资源文件、黑名单中的文件名和 webpack 模块 ID
        paths = paths.filter((item) => !(this.hasStaticExt(item) || this.hasIllegalPaths(item) || this.isModuleId(item, moduleIds)));
        let result: Api[] = [];
        if(paths.length > 0){
            for(let item of paths){
                result.push(new Api(item, fileName ? fileName : this.url));
            }
        }
        return result;
    }


    private parseWithBabel(content: string): string {
        const ast = this.parseToAst(content);
        if(!ast){
            return content;
        }
        return this.foldAst(content, ast);
    }

    /**
     * 解析 js 内容为 AST，内容过大或解析失败时返回 null
     */
    private parseToAst(content: string): any | null {
        if(content.length > 10 * 1024 * 1024){
            return null; // 避免堆内存溢出报错
        }
        try{
            return parse(content, {sourceType: "unambiguous", tokens: false, errorRecovery: true});
        }catch(error){
            return null;
        }
    }

    /**
     * 从 AST 中收集 webpack 模块 ID，用于排除误报为 API path 的字符串
     * 信号1：模块映射表的 key，形如 "/LN1":function(t,e,n){...}
     * 信号2：require 式调用，形如 n("t/Na")（callee 为长度<=2 的标识符且只有一个字符串参数）
     */
    private collectModuleIds(ast: any): Set<string> {
        const moduleKeys = new Set<string>();
        const requireArgs: string[] = [];
        traverse(ast, {
            "ObjectProperty|ObjectMethod"(p: any) {
                const keyNode = p.node.key;
                const valueNode = p.node.value;
                if (types.isStringLiteral(keyNode) && keyNode.value.length > 0 &&
                    (types.isFunctionExpression(valueNode) || types.isFunctionDeclaration(valueNode) || types.isArrowFunctionExpression(valueNode))) {
                    moduleKeys.add(keyNode.value);
                }
            },
            CallExpression(p: any) {
                const { node } = p;
                if (types.isIdentifier(node.callee) && node.callee.name.length <= 2 &&
                    node.arguments.length === 1 && types.isStringLiteral(node.arguments[0])) {
                    requireArgs.push(node.arguments[0].value);
                }
            }
        });
        const result = new Set<string>(moduleKeys);
        for (const arg of requireArgs) {
            // 信号2的字符串需同时出现在模块映射表 key 中，或本身形如短 ID（短且含 / 或大小写混合），避免误杀正常调用
            if (moduleKeys.has(arg) || (arg.length <= 6 && (arg.includes('/') || /[a-z][A-Z]/.test(arg)))) {
                result.add(arg);
            }
        }
        return result;
    }

    /**
     * 判断提取出的路径是否为 webpack 模块 ID
     */
    private isModuleId(apiPath: string, moduleIds: Set<string>): boolean {
        const bare = apiPath.startsWith('/') ? apiPath.slice(1) : apiPath;
        return moduleIds.has(apiPath) || moduleIds.has(bare);
    }

    /**
     * 从 AST 中提取「baseUrl 类成员属性与字符串字面量拼接」形式的 API path
     * 例如：get getOrderUrl(){return this.baseUrl+"test-gift?id="}
     * 若 this.baseUrl 所在的对象字面量中存在同名字符串属性（如 baseUrl: "https://xxx.com/"），
     * 则拼出完整路径并去掉协议和域名部分
     */
    private extractAstConcatPaths(ast: any): string[] {
        const results: string[] = [];
        const BASE_KEY = /^(base[_]?url|api[_]?url|api[_]?base[_]?url)$/i;
        // 栈：记录每层对象字面量中 baseUrl 类属性的字符串字面量值
        const baseStack: (string | null)[] = [];
        const joinAndFilter = (literals: string[]): string | null => {
            if (literals.length === 0) return null;
            let joined = literals.join('');
            // 基本路径特征：仅包含路径常用字符且含有字母，过滤掉普通文案字符串
            if (!/^[a-zA-Z0-9\-_./?=&%#:]+$/.test(joined) || !/[a-zA-Z]/.test(joined)) return null;
            const base = baseStack[baseStack.length - 1];
            if (base) {
                // 用所属对象字面量的 baseUrl 拼出完整路径，并去掉协议和域名，保留路径部分
                const full = base + joined;
                joined = full.replace(/^\w+:\/\/[^/]*/, '');
            }
            return joined;
        };
        traverse(ast, {
            ObjectExpression: {
                enter(p: any) {
                    let base: string | null = null;
                    for (const prop of p.node.properties) {
                        if (types.isObjectProperty(prop) && types.isStringLiteral(prop.value) &&
                            ((types.isIdentifier(prop.key) && BASE_KEY.test(prop.key.name)) ||
                             (types.isStringLiteral(prop.key) && BASE_KEY.test(prop.key.value)))) {
                            base = prop.value.value;
                            break;
                        }
                    }
                    baseStack.push(base);
                },
                exit() {
                    baseStack.pop();
                }
            },
            BinaryExpression: {
                enter(p: any) {
                    const { node } = p;
                    if (node.operator !== '+') return;
                    let hasBaseMember = false;
                    const literals: string[] = [];
                    const walk = (n: any): void => {
                        if (types.isStringLiteral(n)) {
                            literals.push(n.value);
                        } else if (types.isBinaryExpression(n) && n.operator === '+') {
                            walk(n.left);
                            walk(n.right);
                        } else if (types.isCallExpression(n) && types.isMemberExpression(n.callee) &&
                            types.isIdentifier(n.callee.property, { name: 'concat' })) {
                            walk(n.callee.object);
                            n.arguments.forEach((arg: any) => walk(arg));
                        } else if (types.isMemberExpression(n) && !n.computed && types.isIdentifier(n.property) &&
                            BASE_KEY.test(n.property.name)) {
                            hasBaseMember = true;
                        }
                    };
                    walk(node);
                    if (!hasBaseMember) return;
                    const joined = joinAndFilter(literals);
                    if (joined !== null) {
                        results.push(joined);
                    }
                }
            }
        });
        return results;
    }

    /**
     * 对 AST 执行常量折叠（字符串拼接、模板字符串求值等），返回折叠后的代码
     */
    private foldAst(content: string, ast: any): string {
        const visitor = {
            "BinaryExpression|CallExpression"(path: any) {
                const { node } = path;
                // 检查是否是 .concat() 调用
                const isConcat = path.isCallExpression() &&
                    types.isMemberExpression(node.callee) &&
                    types.isIdentifier(node.callee.property, { name: 'concat' });

                // 检查是否是 '+' 运算符
                const isPlus = path.isBinaryExpression({ operator: '+' });
                if (isConcat || isPlus) {
                    const { confident, value } = path.evaluate();
                    if (confident) {
                        path.replaceWith(types.valueToNode(value));
                    }
                }
            },
            "TemplateLiteral"(path: any) { // 处理模板字符串
                if (!path.parentPath.isTaggedTemplateExpression()) {
                    const wholeEvaluated = path.evaluate();
                    if (wholeEvaluated.confident) {
                        path.replaceWith(types.valueToNode(wholeEvaluated.value));
                        return;
                    }
                }

                const expressions = path.get('expressions');
                for (const exprPath of expressions) {
                    const evaluated = exprPath.evaluate();
                    if (evaluated.confident) {
                        exprPath.replaceWith(types.valueToNode(evaluated.value));
                        continue;
                    }

                    // 处理特殊的 let a; a = 'a'; 场景
                    if (exprPath.isIdentifier()) {
                        const binding = exprPath.scope.getBinding(exprPath.node.name);
                        if (binding && !binding.constant && binding.constantViolations.length === 1) {
                            const violationPath = binding.constantViolations[0];
                            if (violationPath.scope === binding.scope &&
                                violationPath.isAssignmentExpression() && 
                                violationPath.node.operator === '=' &&
                                types.isStringLiteral(violationPath.node.right)
                            ) {
                                const assignmentEnd = violationPath.node.end;
                                const currentStart = exprPath.node.start;
                                if (typeof assignmentEnd === 'number' && typeof currentStart === 'number' && assignmentEnd < currentStart) {
                                    exprPath.replaceWith(types.stringLiteral(violationPath.node.right.value));
                                }
                            } else if (violationPath.isIdentifier() && violationPath.scope === binding.scope) {
                                const assignmentPath = violationPath.parentPath;
                                if (
                                    assignmentPath.isAssignmentExpression() &&
                                    assignmentPath.node.operator === '=' &&
                                    assignmentPath.node.left === violationPath.node &&
                                    types.isStringLiteral(assignmentPath.node.right)
                                ) {
                                    const assignmentEnd = assignmentPath.node.end;
                                    const currentStart = exprPath.node.start;
                                    if (typeof assignmentEnd === 'number' && typeof currentStart === 'number' && assignmentEnd < currentStart) {
                                        exprPath.replaceWith(types.stringLiteral(assignmentPath.node.right.value));
                                    }
                                }
                            }
                        }
                    }
                }

                // 合并相邻的字符串 (Quasis 处理)
                const node = path.node;
                for (let i = node.expressions.length - 1; i >= 0; i--) {
                    const expr = node.expressions[i];
                    if (types.isStringLiteral(expr)) {
                        const nextQuasi = node.quasis[i + 1];
                        const currentQuasi = node.quasis[i];
                        if (currentQuasi && nextQuasi) {
                            currentQuasi.value.raw += (expr.value + nextQuasi.value.raw);
                            currentQuasi.value.cooked += (expr.value + nextQuasi.value.cooked);
                            node.quasis.splice(i + 1, 1);
                            node.expressions.splice(i, 1);
                        }
                    }
                }

                if (node.expressions.length === 0 && node.quasis.length === 1) {
                    if (path.parentPath.isTaggedTemplateExpression()) {
                        return; 
                    }
                    path.replaceWith(types.stringLiteral(node.quasis[0].value.cooked || ""));
                }
            }
        };
        traverse(ast, visitor);
        let {code} = generator(ast, {jsescOption:{"minimal":true}});
        return code;
    }

    private async scan(fileName: string): Promise<void> {
        try{
            const content = await fs.promises.readFile(path.join(this.dirPath, fileName), {encoding: "utf-8"});
            const result = this.scanPath(content, fileName);
            result.forEach(item => this.paths.push(item));
            const info = this.scanSensitiveInfo(content, fileName);
            info.forEach(item => this.sensitiveInfo.push(item));
            this.completeCount += 1;
            this.progressBar.update(this.completeCount);
        }catch(error){
            console.log(error);
        }
    }

    private async scanFiles(): Promise<void> {
        const limit = pLimit(this.limitCount);
        const sourceMapDir = path.join(this.dirPath, 'src');
        if(fs.existsSync(sourceMapDir)){
           const files = fs.readdirSync(sourceMapDir) as string[];
           files.forEach(item => this.need2ScanFiles.add(path.join('src', item)));
        }
        
        logger.info("[+] 开始扫描js");
        this.progressBar.start(this.need2ScanFiles.size, 0);
        const promises = Array.from(this.need2ScanFiles).map(fileName => limit(() => this.scan(fileName)));
        await Promise.allSettled(promises);
        
        this.progressBar.stop();
        this.paths = uniqueByPath(this.paths);
        
        if(this.url !== ''){
            await this.deepScan(this.paths);
        }
        
        this.paths = this.paths.filter(item => item.path.indexOf('.js') < 0);
        
        // 确保result目录存在
        const resultDir = path.join(this.dirPath, 'result');
        fs.mkdirSync(resultDir, { recursive: true });
        
        // 写入paths.txt
        const _stream = fs.createWriteStream(path.join(resultDir, 'paths.txt'), { flags: 'a' });
        this.paths.forEach(item => _stream.write(item.path + '\n'));
        _stream.end();
        
        logger.info(`[+] API path 扫描完成，共提取到 ${this.paths.length} 个API，已保存到文件paths.txt中！`);
        const sensitiveInfoJson = '[' + this.sensitiveInfo.map((item: SensitiveInfo) => item.toString()).join(',') + ']';
        fs.writeFileSync(path.join(resultDir, 'sensitive_info.json'), sensitiveInfoJson);
        
        logger.info(`[+] 敏感信息扫描完成，共提取到 ${this.sensitiveInfo.length} 条敏感信息，已保存到文件sensitive_info.json中！`);
        logger.info('[+] 所有文件扫描完成!');
    }
    /**
     * 从json中扫描API、js文件
     */
    private async deepScan(paths: Api[]): Promise<void> {
        const jsPaths: string[] = [];
        paths.forEach(element => {
            const ext = path.extname(element.path).toLowerCase();
            if(ext.indexOf('.js') === 0) {
                jsPaths.push(element.path);
            }
        });
        
        if(jsPaths.length > 0){
            const promises: Promise<void>[] = [];
            
            for(const item of jsPaths){
                const itemLower = item.toLowerCase();
                
                if(itemLower.includes('.json')){
                    logger.log(`[+] 发现路径中存在json文件 ${item} ，尝试扫描API...`);
                    const rep = await getContent(this.url + this.basheURL + item, this.headers);
                    if(rep?.status === 200){
                        await this.deepScan(this.scanPath(rep.data, item));
                        logger.log(`[+] json文件 ${item} 扫描完成`);
                    } else {
                        logger.warn(`[-] json文件加载失败，状态码：${rep?.status || 'unknown'}`);
                    }
                    continue;
                }
                
                if(itemLower.includes('.js') && !this.need2ScanFiles.has(item) && !isBlockedLibrary(item)){
                    logger.log(`[+] 发现API路径中存在js文件 ${item} ，尝试下载并扫描API...`);
                    const downloader = new Downloader(this.mainPageSimHash);
                    const promise = downloader.downloadSingleFile(this.url + item, this.headers, this.dirPath)
                        .then(result => {
                            if(result !== null){
                                this.need2ScanFiles.add(result.filePath);
                                this.scanPath(result.body, result.filePath).forEach(api => this.paths.push(api));
                                logger.log(`[+] js文件 ${item} 扫描完成`);
                            }
                        });
                    promises.push(promise);
                }
            }
            // 等待所有异步操作完成
            await Promise.allSettled(promises);
        }
    }

    //***********工具函数***********

    /**
     * 从 http.get/post("/path")、模板字符串 `/path/${id}` 中提取 API path
     */
    private extractRequestCallPaths(ast: any): string[] {
        const results: string[] = [];
        const methods = new Set(['get', 'post', 'put', 'delete', 'patch', 'request', 'del', 'head', 'fetch']);
        const pushCandidate = (raw: string) => {
            const normalized = normalizeApiCandidate(raw);
            if (normalized) results.push(normalized);
        };
        traverse(ast, {
            CallExpression(p: any) {
                const { node } = p;
                const callee = node.callee;
                let name = '';
                if (types.isMemberExpression(callee) && !callee.computed && types.isIdentifier(callee.property)) {
                    name = callee.property.name.toLowerCase();
                } else if (types.isIdentifier(callee)) {
                    name = callee.name.toLowerCase();
                }
                if (!methods.has(name) || node.arguments.length === 0) return;
                const arg = node.arguments[0];
                if (types.isStringLiteral(arg)) {
                    pushCandidate(arg.value);
                } else if (types.isTemplateLiteral(arg)) {
                    arg.quasis.forEach((quasi: any) => pushCandidate(quasi.value.cooked || ''));
                }
            }
        });
        return results;
    }

    /**
     * 提取数字类型的js文件名
     */
    private extractNumericChunks(content: string, pattern: RegExp, suffix: string): string[] {
        return [...content.matchAll(pattern)].map(item => {
            const match = /^(\d+)\s*:\s*"([0-9a-z]+)"$/.exec(item[0]);
            return match ? [match[1], match[2], suffix].join('.') : '';
        }).filter(Boolean);
    }

    /**
     * 提取带有chunk的js文件名
     */
    private extractNamedChunks(content: string, pattern: RegExp, suffix: string): string[] {
        return [...content.matchAll(pattern)].map(item => {
            const match = /^("?[\w-]+"?)\s*:\s*"([\w]+)"$/.exec(item[0]);
            return match ? [match[1].replace(/"/g, ''), match[2], suffix].join('.') : '';
        }).filter(Boolean);
    }

    /**
     * webpack 运行时把 chunk 文件名拼出来，而不是 name.hash.js：
     * a.p+"js/chunk."+id+".1701937333187.js"
     * 返回相对 script 目录的文件名，由调用方再拼目录。
     */
    private extractConcatChunks(content: string): string[] {
        const tmpl = /\.p\s*\+\s*["']([^"']*)["']\s*\+\s*[A-Za-z_$][\w$]*\s*\+\s*["']([^"']*\.js)["']/;
        const match = tmpl.exec(content);
        if (!match) return [];
        const filePrefix = match[1];
        const suffix = match[2];
        const ids = new Set<string>();
        // 只取值为 1 的预加载表，避免把 css hash 表里的 chunk 名也当成 js 去下载
        const idRe = /"(chunk-[\w-]+)"\s*:\s*1\b/g;
        let item: RegExpExecArray | null;
        while ((item = idRe.exec(content)) !== null) {
            ids.add(item[1]);
        }
        if (ids.size === 0) return [];
        return [...ids].map(id => filePrefix + id + suffix);
    }

    /**
     * 判断前端是否有chunk分包特征
     * @param content 
     * @returns 
     */
    private hasPackedMark(content: string): boolean {
        const rules = [
            /app\.[a-z0-9]{8,20}(\.chunk)?\.js/,
            /runtime\.[a-z0-9]{8,20}(\.chunk)?\.js/,
            /scripts\.[a-z0-9]{8,20}(\.chunk)?\.js/,
            /main\.[a-z0-9]{8,20}(\.chunk)?\.js/,
        ];
        return rules.some(rule => rule.test(content));
    }

    private hasIllegalPaths(path: string | null): boolean {
        if (path === null) return true;
        return blockedPaths.test(path.toLowerCase()) || 
                path.startsWith('/@') || 
                path.startsWith('/modules/') || 
                path.startsWith('/node_modules/') || 
                path.startsWith('/views') ||
                path.endsWith('.');
    }

    private hasStaticExt(apiPath: string): boolean {
        const ext = path.extname(apiPath).toLowerCase();
        const hasStaticExt = STATIC_EXTENSIONS.has(ext);
        
        switch (this.packType) {
            case 1: // webpack 打包，chunk 已由运行时单独解析
                return hasStaticExt || JS_EXTENSIONS.has(ext);
            case 2: // vite 打包
                return hasStaticExt || JS_EXTENSIONS.has(ext);
            default:
                return hasStaticExt || JS_EXTENSIONS.has(ext);
        }
    }

    /**
     * 计算每行的起始位置
     */
    private calculateLineStartPositions(lines: string[]): number[] {
        const lineStartPositions: number[] = [];
        let position = 0;
        for (let i = 0; i < lines.length; i++) {
            lineStartPositions[i] = position;
            position += lines[i].length + 1;
        }
        return lineStartPositions;
    }

    private findLineNumber(matchIndex: number, lineStartPositions: number[]): number {
        let left = 0;
        let right = lineStartPositions.length - 1;
        
        while (left <= right) {
            const mid = Math.floor((left + right) / 2);
            if (matchIndex >= lineStartPositions[mid] && 
                (mid === lineStartPositions.length - 1 || matchIndex < lineStartPositions[mid + 1])) {
                return mid + 1;
            } else if (matchIndex < lineStartPositions[mid]) {
                right = mid - 1;
            } else {
                left = mid + 1;
            }
        }
        return lineStartPositions.length;
    }

}

function escapeRegExp(expr: string): string {
    return expr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); 
}


export default Site;