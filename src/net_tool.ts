import got from "got";
import pLimit from "p-limit";
import path from 'path';
import { Buffer } from 'buffer';
import { createWriteStream, promises as ps } from 'fs';
import fs from 'fs';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { SingleBar } from 'cli-progress';
import log4js from './log4js.config';
import { SimpleSimHash } from './simhash';
import { extractScources } from './extract_map';

const logger = log4js.getLogger();

interface HttpResponse {
    status: number;
    data: string;
}

type DownloadResult = 'success' | 'missing' | 'failed';

interface GotOptions {
    url: string;
    headers: Record<string, string>;
    timeout: {
        socket: number;
        request: number;
    };
    https: {
        rejectUnauthorized: boolean;
    };
    followRedirect: boolean;
    throwHttpErrors?: boolean;
    method?: string;
    retry: {
        limit: number;
        methods: string[];
        statusCodes: number[];
        errorCodes: string[];
    };
    hooks?: {
        beforeRetry?: Array<(error: any, retryCount: number) => void>;
    };
}

const uas: string[] = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.6533.100 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:120.0) Gecko/20100101 Firefox/120.0",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15"
];
const RETRYABLE_ERROR_CODES = [
    'ETIMEDOUT',
    'ECONNRESET',
    'ECANCELED',
    'EAI_AGAIN',
    'ECONNREFUSED',
    'EPIPE'
];
const options: GotOptions = {
    url: '',
    headers: {
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
    },
    timeout: {
        socket: 15000,
        request: 30000
    },
    https: {
        rejectUnauthorized: false // 忽略https证书错误
    },
    followRedirect: true,
    retry: {
        limit: 2,
        methods: ['GET'],
        statusCodes: [408, 429, 500, 502, 503, 504],
        errorCodes: RETRYABLE_ERROR_CODES
    }
};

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

function createRequestOptions(url: string, defineHeaders: Record<string, string>): GotOptions {
    return {
        ...options,
        url,
        headers: {...options.headers, ...getRandomUa(), ...defineHeaders},
        hooks: {
            beforeRetry: [(error: any, retryCount: number) => {
                logger.info(`\n[-] ${url} 请求失败，正在重试... (${retryCount}/2): ${error.message}`);
            }]
        }
    };
}

function getRandomUa(): Record<string, string> {
    return {"User-Agent": uas[Math.floor(Math.random() * (uas.length))]};
}

export function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

export async function getContent(url: string, defineHeaders: Record<string, string>): Promise<HttpResponse | undefined> {
    const requestOptions = createRequestOptions(url, defineHeaders);
    requestOptions.method = 'GET';
    try{
        const response = await got(requestOptions as any);
        return {"status": response.statusCode, "data": response.body};
    }catch(err: any){
        if(RETRYABLE_ERROR_CODES.includes(err.code)) {
            logger.error(`\n[-] 请求失败 ${url}, 错误原因: ${err.message}`);
            return undefined;
        }
        // 其他情况返回响应状态
        return {
            "status": err.response?.statusCode || 0,
            "data": err.response?.body || ""
        };
    }
}

export class Downloader {
    private aliveScripts: string[];
    private completeCount: number;
    private progressBar: SingleBar;
    private contentHash: number;
    private total: number;

    constructor(contentHash:number) {
        this.aliveScripts = [];
        this.completeCount = 0;
        this.total = 0;
        this.contentHash = contentHash;
        this.progressBar = new SingleBar({
            format: 'JS 文件下载进度： |{bar}| {percentage}% || {value}/{total} Files',
            barCompleteChar: '\u2588',
            barIncompleteChar: '\u2591',
            hideCursor: true,
            clearOnComplete: false, // 进度条结束后关闭显示
            stopOnComplete: false,
            noTTYOutput: false 
        });
    }

    private updateBar(): void {
        this.completeCount += 1;
        this.progressBar.update(this.completeCount);
    }

    /**
     * 判断响应内容是否应该保存为 JS 文件：
     * Content-Type 为 JS 时直接保存；HTML 视为 SPA fallback 页面丢弃；
     * 其他情况回退到 SimHash 相似度判断
     */
    private shouldSaveAsJs(contentType: string, body: string): boolean {
        const ctype = String(contentType || '').toLowerCase();
        if (/javascript|ecmascript/.test(ctype)) return true;
        if (/text\/html/.test(ctype)) return false;
        const distance = SimpleSimHash.getDistance(this.contentHash, SimpleSimHash.compute(body));
        return distance > 3;
    }

    /**
     * 下载单个文件
     * @param urlString 文件URL
     * @param defineHeader 自定义请求头
     * @param dirName 保存目录
     * @returns Promise<{body: string, filePath: string} | null> 成功返回响应体和文件路径，失败返回null
     */
    public async downloadSingleFile(urlString: string, defineHeader: Record<string, string>, dirName: string): Promise<{body: string, filePath: string} | null> {
        const urlObj = new URL(urlString);
        const fileName = urlObj.pathname.replace(/\//g, '_').slice(1);
        const filePath = path.join(dirName, fileName);
        const requestOptions = createRequestOptions(urlString, defineHeader);

        try {
            const response = await got(requestOptions as any);
            if(response.statusCode === 200){
                if(this.shouldSaveAsJs(response.headers?.['content-type'] || '', response.body)){
                    await fs.promises.writeFile(filePath, response.body, 'utf-8');
                    return { body: response.body, filePath: fileName};
                } else {
                    logger.warn("[-] 文件不存在" + urlString);
                }
            }
            return null;
        } catch(err: any){
            if(err?.response?.statusCode === 404){
                logger.warn("[-] 文件未找到: " + urlString);
            }else{
                logger.error("[-] 文件下载失败 " + urlString + "，错误详情: " + (err?.message || err));
            }
            return null;
        }
    }

    /**
     * 下载单个JS文件（用于批量下载）
     * @param urlString 文件URL
     * @param defineHeader 自定义请求头
     * @param dirName 保存目录
     * @returns Promise<boolean> 是否下载成功
     */
    private async downloadJSFile(urlString: string, defineHeader: Record<string, string>, dirName: string): Promise<DownloadResult> {
        const urlObj = new URL(urlString);
        const fileName = urlObj.pathname.replace(/\//g, '_').slice(1);
        const filePath = path.join(dirName, fileName);
        const tempFilePath = `${filePath}.tmp`;
        const requestOptions = createRequestOptions(urlString, defineHeader);
        requestOptions.throwHttpErrors = false;

        try {
            const stream = got.stream(requestOptions as any);
            const response: any = await new Promise((resolve: (value: any) => void, reject: (reason?: any) => void) => {
                stream.once('response', resolve);
                stream.once('error', reject);
            });

            if(response.statusCode !== 200){
                stream.resume();
                return response.statusCode === 404 || response.statusCode === 403 ? 'missing' : 'failed';
            }

            const MAX_TAIL_SIZE = 512;
            let tailBuffer = Buffer.alloc(0);
            const tailTransform = new Transform({
                transform(chunk: Buffer, _encoding: any, callback: any) {
                    tailBuffer = Buffer.concat([tailBuffer, chunk]);
                    if (tailBuffer.length > MAX_TAIL_SIZE) tailBuffer = tailBuffer.subarray(tailBuffer.length - MAX_TAIL_SIZE);
                    callback(null, chunk);
                }
            });
            await pipeline(stream, tailTransform, createWriteStream(tempFilePath));
            await ps.rename(tempFilePath, filePath);
            this.aliveScripts.push(fileName);

            const tailString = tailBuffer.toString('utf-8');
            const mapMatch = tailString.match(/[\/#][@#]\s*sourceMappingURL=([^\s]+)/);
            if (mapMatch && mapMatch[1]) {
                const mapUrl = resolveUrl(mapMatch[1].trim(), urlString);
                if (!mapUrl) return 'success';
                logger.info('[+] 发现source map文件，尝试下载并提取源代码： ' + mapUrl);
                const mapDir = path.join(dirName, 'src');
                fs.mkdirSync(mapDir, { recursive: true });
                const res = await getContent(mapUrl, defineHeader);
                if(res && res.status === 200){
                    try {
                        extractScources(res.data, mapDir);
                        logger.info(`[+] source map文件 ${mapUrl} 提取完成。`);
                    } catch (error: any) {
                        logger.warn(`[-] source map文件 ${mapUrl} 提取失败: ${error.message}`);
                    }
                }else{
                    logger.warn(`[-] source map文件 ${mapUrl} 不存在。`);
                }
            }
            return 'success';
        } catch(err: any){
            await ps.unlink(tempFilePath).catch(() => undefined);
            if(err?.response?.statusCode === 404 || err?.response?.statusCode === 403){
                logger.warn("[-] 文件未找到: " + urlString);
                return 'missing';
            }
            logger.error("[-] 文件下载失败 " + urlString + "，错误详情: " + (err?.message || err));
            return 'failed';
        }
    }

    /**
     * 下载多个文件
     * @param urls 文件URL数组
     * @param defineHeader 自定义请求头
     * @param dirName 保存目录
     * @param threadCount 并发线程数
     * @returns Promise<string[]> 成功下载的文件路径数组
     */
    async downloadAll(urls: string[], defineHeader: Record<string, string>, dirName: string, threadCount: number): Promise<string[]> {
        const limit = pLimit(Math.max(1, threadCount));
        this.aliveScripts = [];
        let pending = [...new Set(urls)];
        let missingCount = 0;
        const maxPasses = 3;

        for (let pass = 0; pass < maxPasses && pending.length > 0; pass++) {
            if (pass > 0) logger.info(`[+] ${pending.length} 个文件下载失败，正在进行第 ${pass}/${maxPasses - 1} 次重试...`);
            this.total = pending.length;
            this.completeCount = 0;
            this.progressBar.start(this.total, 0);
            const retryable: string[] = [];
            await Promise.all(pending.map(url => limit(async () => {
                const result = await this.downloadJSFile(url, defineHeader, dirName);
                if (result === 'failed') retryable.push(url);
                if (result === 'missing') missingCount += 1;
                this.updateBar();
            })));
            pending = [...new Set(retryable)];
        }
        this.progressBar.stop();
        if (pending.length > 0) {
            logger.warn(`[-] 以下 ${pending.length} 个文件重试后仍下载失败，可能缺失：\n  ` + pending.join('\n  '));
        }
        if (missingCount > 0) logger.warn(`[-] ${missingCount} 个文件不存在或访问被拒绝，已跳过。`);
        return [...new Set(this.aliveScripts)];
    }
}
