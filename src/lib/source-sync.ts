import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cmsRequestHeaders, parseSearchList } from './cms-parser';
import { getEnvLiveSources } from './env-live-sources';
import { getEnvSources } from './env-sources';
import { fetchUpstream, type FetchOptions } from './fetch-utils';
import { parseM3u } from './m3u-parser';
import type {
  LiveSourceConfig,
  SourceConfig,
  SourceSyncRemovedSource,
  SourceSyncResponse,
} from './types';

/**
 * 登录后的源自动同步（iptv-org/iptv）。
 *
 * 需求与边界：
 * - 只有 /api/source-sync 会真正访问上游；该路由强制鉴权，未登录直接 401，
 *   因此未登录（或只打开登录框）不会产生任何检测流量；/api/status 只读取本地结果。
 * - 两次成功检测之间固定间隔 7 天。用户每天登录会每天触发一次到期判断，
 *   但只有满 7 天才真正请求上游。
 * - iptv-org/iptv 只提供直播 M3U / 频道数据，不提供 Apple CMS 点播接口；
 *   因此这里对现有预置点播源做接口可用性复检与清理，不会凭空新增点播源。
 * - 直播源按「源级」校验：请求 M3U、确认是 #EXTM3U 且能解析出频道，剔除失效 URL。
 *   频道级逐条测活仍由现有 /api/live/probe（前端「测活」）按需完成，不放进登录流程。
 * - 全部候选都失败时保留旧列表（避免断网时把可用配置清空），不推进 lastSyncAt，
 *   下次登录退避后可重试；单个源失败则按“仅保留可用源”剔除。
 * - 结果落盘到项目运行目录的 .libretv/source-sync.json（可用 SOURCE_SYNC_STATE_FILE 覆盖），
 *   服务重启后仍保留 7 天节流与上次清理结果。
 */

export const SOURCE_SYNC_INTERVAL_DAYS = 7;
export const SOURCE_SYNC_INTERVAL_MS = SOURCE_SYNC_INTERVAL_DAYS * 24 * 60 * 60 * 1000;

/** 同步整体失败后的重试退避：避免断网时每次刷新页面都把所有源再打一遍 */
const RETRY_BACKOFF_MS = 10 * 60 * 1000;
const VOD_TIMEOUT_MS = 8_000;
const LIVE_TIMEOUT_MS = 10_000;
const VOD_CONCURRENCY = 6;
const LIVE_CONCURRENCY = 8;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const IPTV_ORG_COMMIT_URL = 'https://api.github.com/repos/iptv-org/iptv/commits/master';

export interface SourceSyncState {
  version: 1;
  /** 预置源列表指纹：source-presets.json 变更后立即重新检测，不再等满 7 天 */
  seedHash: string;
  lastSyncAt: number;
  lastAttemptAt?: number;
  lastError?: string;
  repoCommit?: string;
  repoUpdatedAt?: string;
  sources: SourceConfig[];
  liveSources: LiveSourceConfig[];
  removedSources: SourceSyncRemovedSource[];
  removedLiveSources: SourceSyncRemovedSource[];
  stats: {
    vodChecked: number;
    liveChecked: number;
    liveChannels: number;
    durationMs: number;
  };
}

export interface EffectiveSourcePresets {
  sources: SourceConfig[];
  liveSources: LiveSourceConfig[];
  seedHash: string;
  synced: boolean;
  lastSyncAt?: number;
  repoCommit?: string;
}

interface ValidationOutcome {
  ok: boolean;
  error?: string;
  /** 点播接口搜索 "test" 返回的条目数（仅用于诊断） */
  items?: number;
  /** 直播 M3U 解析出的频道数 */
  channels?: number;
}

interface RepoRef {
  sha: string;
  date?: string;
}

let inFlight: Promise<SourceSyncResponse> | null = null;

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return '请求超时';
    return err.message || '请求失败';
  }
  return '请求失败';
}

export function getSourceSyncStateFile(): string {
  const override = process.env.SOURCE_SYNC_STATE_FILE?.trim();
  if (override) return path.resolve(override);
  // standalone 下 server.js 会 chdir 到 libretv/，因此状态落在 libretv/.libretv/
  return path.join(process.cwd(), '.libretv', 'source-sync.json');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function loadSourceSyncState(file = getSourceSyncStateFile()): SourceSyncState | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isRecord(parsed) || parsed.version !== 1) return null;
    if (typeof parsed.seedHash !== 'string') return null;
    if (!Array.isArray(parsed.sources) || !Array.isArray(parsed.liveSources)) return null;
    if (parsed.repoCommit !== undefined && typeof parsed.repoCommit !== 'string') return null;
    if (parsed.lastSyncAt !== undefined && typeof parsed.lastSyncAt !== 'number') return null;
    if (parsed.lastAttemptAt !== undefined && typeof parsed.lastAttemptAt !== 'number') return null;
    if (parsed.lastError !== undefined && typeof parsed.lastError !== 'string') return null;
    return parsed as unknown as SourceSyncState;
  } catch {
    // 首次运行、状态文件损坏或不可读：视为从未同步，下次登录重新检测
    return null;
  }
}

function saveSourceSyncState(state: SourceSyncState, file = getSourceSyncStateFile()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    // Windows 上目标被占用等极端情况：退回复制后清理临时文件
    fs.copyFileSync(tmp, file);
    fs.rmSync(tmp, { force: true });
  }
}

function seedHashOf(sources: SourceConfig[], liveSources: LiveSourceConfig[]): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ sources, liveSources }))
    .digest('hex');
}

function getEnvSeed(): { sources: SourceConfig[]; liveSources: LiveSourceConfig[] } {
  return { sources: getEnvSources(), liveSources: getEnvLiveSources() };
}

/**
 * /api/status 与 /api/source-sync 共用的当前有效预置源：
 * 已有对应 seedHash 的同步结果时返回清理后的列表，否则回落到环境变量预置。
 */
export function getEffectiveSourcePresets(): EffectiveSourcePresets {
  const seed = getEnvSeed();
  const seedHash = seedHashOf(seed.sources, seed.liveSources);
  const stored = loadSourceSyncState();
  if (stored && stored.seedHash === seedHash) {
    return {
      sources: stored.sources,
      liveSources: stored.liveSources,
      seedHash,
      synced: true,
      lastSyncAt: stored.lastSyncAt || undefined,
      repoCommit: stored.repoCommit,
    };
  }
  return { ...seed, seedHash, synced: false };
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await fn(items[index], index);
    }
  };
  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  return results;
}

function joinQuery(url: string, query: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}${query}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 单源请求最多尝试两次：仅对网络异常/超时与 5xx 重试一次（404 等明确失效不重试）。
 * fetchUpstream 内部以同一个 AbortSignal 做多次 attempt，超时后 signal 已中止；
 * 因此这里重新发起一次完整调用，换取新的超时预算，降低短暂抖动导致误删。
 */
async function fetchWithRetry(url: string, options: FetchOptions): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchUpstream(url, options);
      if (res.status >= 500 && attempt === 0) {
        lastError = new Error(`HTTP ${res.status}`);
        await delay(250);
        continue;
      }
      return res;
    } catch (err) {
      lastError = err;
      if (attempt === 0) await delay(250);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('请求失败');
}

/** 点播源可用性：与 /api/source/test 同口径请求一次搜索，能返回合法 CMS JSON 即视为可用 */
async function validateVodSource(source: SourceConfig): Promise<ValidationOutcome> {
  const base = source.url.replace(/\/+$/, '');
  const target = joinQuery(base, 'ac=videolist&wd=test');
  try {
    const res = await fetchWithRetry(target, {
      timeoutMs: VOD_TIMEOUT_MS,
      retries: 0,
      headers: cmsRequestHeaders(),
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      return { ok: false, error: '返回内容不是合法 JSON' };
    }
    const list = parseSearchList(data, {
      key: source.key,
      name: source.name,
      url: source.url,
    });
    return { ok: true, items: list.length };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/** 直播源可用性：M3U 请求成功、含 #EXTM3U 头、可解析出至少一个频道 */
async function validateLiveSource(live: LiveSourceConfig): Promise<ValidationOutcome> {
  try {
    // 与 /api/live/playlist 相同口径：allowPrivate 仅在 LIVE_ALLOW_PRIVATE=1 时生效
    const res = await fetchWithRetry(live.url, {
      timeoutMs: LIVE_TIMEOUT_MS,
      retries: 0,
      allowPrivate: true,
      headers: { 'User-Agent': USER_AGENT, Accept: '*/*' },
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const text = (await res.text()).replace(/^\uFEFF/, '').trimStart();
    if (!text.startsWith('#EXTM3U')) return { ok: false, error: '不是有效的 M3U 列表' };
    const channels = parseM3u(text, live.url);
    if (channels.length === 0) return { ok: false, error: '播放列表为空' };
    return { ok: true, channels: channels.length };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/** 读取 iptv-org/iptv 仓库最新提交作为同步版本记录；失败不影响源校验 */
async function fetchIptvOrgRepoCommit(): Promise<RepoRef | undefined> {
  try {
    const res = await fetchUpstream(IPTV_ORG_COMMIT_URL, {
      timeoutMs: 8_000,
      retries: 0,
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as {
      sha?: unknown;
      commit?: { committer?: { date?: unknown }; author?: { date?: unknown } };
    };
    if (typeof data.sha !== 'string' || !data.sha) return undefined;
    const date = data.commit?.committer?.date ?? data.commit?.author?.date;
    return {
      sha: data.sha.slice(0, 12),
      date: typeof date === 'string' ? date : undefined,
    };
  } catch {
    return undefined;
  }
}

function presetSignature(list: (SourceConfig | LiveSourceConfig)[]): string {
  return JSON.stringify(
    list.map((source) => ({
      name: source.name,
      url: source.url,
      epg: 'epg' in source ? source.epg ?? '' : '',
      detail: 'detail' in source ? source.detail ?? '' : '',
      isAdult: 'isAdult' in source ? source.isAdult ?? false : false,
    }))
  );
}

function filterByOutcomes<T extends { name: string; url: string }>(
  candidates: T[],
  outcomes: ValidationOutcome[],
  previous: T[]
): { survivors: T[]; removed: SourceSyncRemovedSource[]; allFailed: boolean } {
  const survivors: T[] = [];
  const removed: SourceSyncRemovedSource[] = [];
  candidates.forEach((candidate, index) => {
    if (outcomes[index]?.ok) survivors.push(candidate);
    else removed.push({ name: candidate.name, url: candidate.url });
  });

  // 逐源失败是正常清理；但整类全灭更可能是断网 / 上游临时故障——
  // 保留旧列表并等待下次重试，避免把用户唯一可用的配置清成空。
  if (candidates.length > 0 && survivors.length === 0) {
    return {
      survivors: previous.length > 0 ? previous : candidates,
      removed: [],
      allFailed: true,
    };
  }
  return { survivors, removed, allFailed: false };
}

async function doRunSourceSync(now: number): Promise<SourceSyncResponse> {
  const seed = getEnvSeed();
  const seedHash = seedHashOf(seed.sources, seed.liveSources);
  const stored = loadSourceSyncState();
  const storedSame = stored && stored.seedHash === seedHash ? stored : null;

  const currentSources = storedSame ? storedSame.sources : seed.sources;
  const currentLive = storedSame ? storedSame.liveSources : seed.liveSources;
  const base: SourceSyncResponse = {
    checked: false,
    due: false,
    updated: false,
    sources: currentSources,
    liveSources: currentLive,
    removedSources: storedSame?.removedSources ?? [],
    removedLiveSources: storedSame?.removedLiveSources ?? [],
    lastSyncAt: storedSame?.lastSyncAt || undefined,
    nextSyncAt: storedSame?.lastSyncAt
      ? storedSame.lastSyncAt + SOURCE_SYNC_INTERVAL_MS
      : undefined,
    repoCommit: storedSame?.repoCommit,
  };

  // 未配置任何预置源时不做无意义的网络检测
  if (seed.sources.length === 0 && seed.liveSources.length === 0) return base;

  const due =
    !storedSame ||
    !storedSame.lastSyncAt ||
    now - storedSame.lastSyncAt >= SOURCE_SYNC_INTERVAL_MS;
  if (!due) return base;

  // 上次整轮失败：短时间内不重复打上游；seed 变了（配置更新）则立即重试
  if (
    storedSame?.lastError &&
    storedSame.lastAttemptAt &&
    now >= storedSame.lastAttemptAt &&
    now - storedSame.lastAttemptAt < RETRY_BACKOFF_MS
  ) {
    return { ...base, due: true, error: storedSame.lastError };
  }

  const started = Date.now();
  const [repoRef, vodOutcomes, liveOutcomes] = await Promise.all([
    fetchIptvOrgRepoCommit(),
    mapLimit(seed.sources, VOD_CONCURRENCY, validateVodSource),
    mapLimit(seed.liveSources, LIVE_CONCURRENCY, validateLiveSource),
  ]);

  const vod = filterByOutcomes(
    seed.sources,
    vodOutcomes,
    storedSame ? storedSame.sources : seed.sources
  );
  const live = filterByOutcomes(
    seed.liveSources,
    liveOutcomes,
    storedSame ? storedSame.liveSources : seed.liveSources
  );

  const failedParts: string[] = [];
  if (vod.allFailed) failedParts.push(`点播源全部检测失败（${seed.sources.length} 个）`);
  if (live.allFailed) failedParts.push(`直播源全部检测失败（${seed.liveSources.length} 个）`);
  const complete = failedParts.length === 0;
  const lastSyncAt = complete ? now : (storedSame?.lastSyncAt ?? 0);
  const lastError = complete
    ? undefined
    : `${failedParts.join('；')}，已保留旧列表，稍后重试`;

  const liveChannels = seed.liveSources.reduce(
    (sum, _source, index) =>
      sum + (liveOutcomes[index]?.ok ? (liveOutcomes[index].channels ?? 0) : 0),
    0
  );

  const nextState: SourceSyncState = {
    version: 1,
    seedHash,
    lastSyncAt,
    lastAttemptAt: now,
    lastError,
    repoCommit: repoRef?.sha ?? stored?.repoCommit,
    repoUpdatedAt: repoRef?.date ?? stored?.repoUpdatedAt,
    sources: vod.survivors,
    liveSources: live.survivors,
    removedSources: vod.removed,
    removedLiveSources: live.removed,
    stats: {
      vodChecked: seed.sources.length,
      liveChecked: seed.liveSources.length,
      liveChannels,
      durationMs: Date.now() - started,
    },
  };

  let saveError: string | undefined;
  try {
    saveSourceSyncState(nextState);
  } catch (err) {
    saveError = `同步结果保存失败：${errorMessage(err)}`;
    console.warn('[LibreTV] 源自动同步状态写入失败：', saveError);
  }

  const updated =
    presetSignature(currentSources) !== presetSignature(vod.survivors) ||
    presetSignature(currentLive) !== presetSignature(live.survivors);

  return {
    checked: true,
    due: true,
    updated,
    sources: vod.survivors,
    liveSources: live.survivors,
    removedSources: vod.removed,
    removedLiveSources: live.removed,
    lastSyncAt: lastSyncAt || undefined,
    nextSyncAt: lastSyncAt ? lastSyncAt + SOURCE_SYNC_INTERVAL_MS : undefined,
    repoCommit: nextState.repoCommit,
    error: lastError ?? saveError,
  };
}

/**
 * 检查并（到期时）执行源同步。同一时刻只跑一份；未登录的调用应在路由层被 guardRequest 拦掉。
 */
export function runSourceSync(now = Date.now()): Promise<SourceSyncResponse> {
  if (inFlight) return inFlight;
  inFlight = doRunSourceSync(now)
    .catch((err): SourceSyncResponse => {
      const effective = getEffectiveSourcePresets();
      return {
        checked: true,
        due: true,
        updated: false,
        sources: effective.sources,
        liveSources: effective.liveSources,
        removedSources: [],
        removedLiveSources: [],
        lastSyncAt: effective.lastSyncAt,
        nextSyncAt: effective.lastSyncAt
          ? effective.lastSyncAt + SOURCE_SYNC_INTERVAL_MS
          : undefined,
        repoCommit: effective.repoCommit,
        error: errorMessage(err),
      };
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}
