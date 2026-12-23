import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./fetch-utils', () => ({
  fetchUpstream: vi.fn(),
}));

import { fetchUpstream } from './fetch-utils';
import {
  getEffectiveSourcePresets,
  loadSourceSyncState,
  runSourceSync,
  SOURCE_SYNC_INTERVAL_MS,
  type SourceSyncState,
} from './source-sync';

const fetchMock = vi.mocked(fetchUpstream);
const REPO_COMMIT_URL = 'https://api.github.com/repos/iptv-org/iptv/commits/master';
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function text(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'audio/x-mpegurl' } });
}

function setPresets(
  sources: { name: string; url: string }[],
  liveSources: { name: string; url: string }[]
): void {
  process.env.DEFAULT_SOURCES = JSON.stringify(sources);
  process.env.DEFAULT_LIVE_SOURCES = JSON.stringify(liveSources);
}

function repoOk(): Response {
  return json({
    sha: 'abcdef1234567890deadbeef',
    commit: { committer: { date: '2026-12-23T00:00:00Z' } },
  });
}

const VOD_A = { name: '点播A', url: 'https://vod-a.example/api.php/provide/vod' };
const VOD_B = { name: '点播B', url: 'https://vod-b.example/api.php/provide/vod' };
const LIVE_A = { name: '直播A', url: 'https://live-a.example/list.m3u' };
const LIVE_B = { name: '直播B', url: 'https://live-b.example/list.m3u' };

let tmpDir = '';

beforeEach(() => {
  vi.clearAllMocks();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'libretv-source-sync-'));
  process.env.SOURCE_SYNC_STATE_FILE = path.join(tmpDir, 'source-sync.json');
  delete process.env.DEFAULT_SOURCES;
  delete process.env.DEFAULT_LIVE_SOURCES;
});

afterEach(() => {
  delete process.env.SOURCE_SYNC_STATE_FILE;
  delete process.env.DEFAULT_SOURCES;
  delete process.env.DEFAULT_LIVE_SOURCES;
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('runSourceSync', () => {
  it('到期时校验并清理失效源，7 天内不再访问上游，满 7 天后重新检测', async () => {
    setPresets([VOD_A, VOD_B], [LIVE_A, LIVE_B]);
    fetchMock.mockImplementation(async (url: string) => {
      if (url === REPO_COMMIT_URL) return repoOk();
      if (url.includes('vod-a.example')) return json({ code: 1, list: [{ vod_id: 1, vod_name: '测试' }] });
      if (url.includes('vod-b.example')) return json({}, 404);
      if (url.includes('live-a.example')) {
        return text('#EXTM3U\n#EXTINF:-1 tvg-id="a",A\nhttps://stream.example/a.m3u8\n');
      }
      if (url.includes('live-b.example')) return text('<html>not a playlist</html>');
      throw new Error(`unexpected url ${url}`);
    });

    const first = await runSourceSync(NOW);
    expect(first.checked).toBe(true);
    expect(first.due).toBe(true);
    expect(first.updated).toBe(true);
    expect(first.sources.map((s) => s.name)).toEqual(['点播A']);
    expect(first.liveSources.map((s) => s.name)).toEqual(['直播A']);
    expect(first.removedSources).toEqual([{ name: '点播B', url: VOD_B.url }]);
    expect(first.removedLiveSources).toEqual([{ name: '直播B', url: LIVE_B.url }]);
    expect(first.error).toBeUndefined();
    expect(first.lastSyncAt).toBe(NOW);
    expect(first.nextSyncAt).toBe(NOW + SOURCE_SYNC_INTERVAL_MS);
    expect(first.repoCommit).toBe('abcdef123456');
    expect(fetchMock).toHaveBeenCalledTimes(5);

    const file = process.env.SOURCE_SYNC_STATE_FILE!;
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as SourceSyncState;
    expect(saved.lastSyncAt).toBe(NOW);
    expect(saved.repoCommit).toBe('abcdef123456');
    expect(saved.seedHash).toMatch(/^[a-f0-9]{64}$/);
    expect(saved.sources.map((s) => s.name)).toEqual(['点播A']);
    expect(saved.stats).toMatchObject({ vodChecked: 2, liveChecked: 2, liveChannels: 1 });

    // /api/status 读取到的也是清理后的列表
    expect(getEffectiveSourcePresets().sources.map((s) => s.name)).toEqual(['点播A']);
    expect(getEffectiveSourcePresets().liveSources.map((s) => s.name)).toEqual(['直播A']);

    fetchMock.mockClear();
    const second = await runSourceSync(NOW + 6 * DAY_MS);
    expect(second.checked).toBe(false);
    expect(second.due).toBe(false);
    expect(second.sources.map((s) => s.name)).toEqual(['点播A']);
    expect(second.liveSources.map((s) => s.name)).toEqual(['直播A']);
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockClear();
    const third = await runSourceSync(NOW + 7 * DAY_MS);
    expect(third.checked).toBe(true);
    expect(third.due).toBe(true);
    expect(third.updated).toBe(false);
    expect(third.sources.map((s) => s.name)).toEqual(['点播A']);
    expect(third.lastSyncAt).toBe(NOW + 7 * DAY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('整类源全部失败时保留旧列表，不推进同步时间，退避后再重试', async () => {
    setPresets([VOD_A], [LIVE_A]);
    fetchMock.mockImplementation(async (url: string) => {
      if (url === REPO_COMMIT_URL) return repoOk();
      throw new Error('network down');
    });

    const first = await runSourceSync(NOW);
    expect(first.checked).toBe(true);
    expect(first.updated).toBe(false);
    expect(first.sources.map((s) => s.name)).toEqual(['点播A']);
    expect(first.liveSources.map((s) => s.name)).toEqual(['直播A']);
    expect(first.lastSyncAt).toBeUndefined();
    expect(first.error).toMatch(/保留旧列表/);

    const saved = loadSourceSyncState();
    expect(saved?.lastSyncAt).toBe(0);
    expect(saved?.lastError).toMatch(/检测失败/);

    // 10 分钟退避内不重复打上游
    fetchMock.mockClear();
    const blocked = await runSourceSync(NOW + 60_000);
    expect(blocked.checked).toBe(false);
    expect(blocked.due).toBe(true);
    expect(blocked.error).toMatch(/检测失败/);
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockClear();
    const retried = await runSourceSync(NOW + 11 * 60_000);
    expect(retried.checked).toBe(true);
    expect(retried.error).toMatch(/检测失败/);
    expect(fetchMock).toHaveBeenCalled();
  });

  it('只有一类失败时，成功的一类照常更新', async () => {
    setPresets([VOD_A, VOD_B], [LIVE_A]);
    fetchMock.mockImplementation(async (url: string) => {
      if (url === REPO_COMMIT_URL) return repoOk();
      if (url.includes('vod-a.example')) return json({ list: [{ vod_id: '1' }] });
      if (url.includes('vod-b.example')) return json({ list: [] });
      if (url.includes('live-a.example')) throw new Error('connect timeout');
      throw new Error(`unexpected ${url}`);
    });

    const res = await runSourceSync(NOW);
    expect(res.checked).toBe(true);
    expect(res.sources.map((s) => s.name)).toEqual(['点播A', '点播B']);
    expect(res.liveSources.map((s) => s.name)).toEqual(['直播A']);
    expect(res.removedSources).toEqual([]);
    expect(res.error).toMatch(/直播源全部检测失败/);
    expect(res.lastSyncAt).toBeUndefined();
    expect(loadSourceSyncState()?.sources.map((s) => s.name)).toEqual(['点播A', '点播B']);
  });

  it('预置源配置变化时不必等满 7 天，立即按新种子重新检测', async () => {
    setPresets([VOD_A], [LIVE_A]);
    fetchMock.mockImplementation(async (url: string) => {
      if (url === REPO_COMMIT_URL) return repoOk();
      if (url.includes('vod-a.example')) return json({ list: [] });
      if (url.includes('live-a.example')) return text('#EXTM3U\n#EXTINF:-1,A\nhttps://stream.example/a.m3u8\n');
      throw new Error(`unexpected ${url}`);
    });
    await runSourceSync(NOW);

    const VOD_C = { name: '点播C', url: 'https://vod-c.example/api.php/provide/vod' };
    setPresets([VOD_C], [LIVE_A]);
    fetchMock.mockImplementation(async (url: string) => {
      if (url === REPO_COMMIT_URL) return repoOk();
      if (url.includes('vod-c.example')) return json({ list: [{ vod_id: '9' }] });
      if (url.includes('live-a.example')) return text('#EXTM3U\n#EXTINF:-1,A\nhttps://stream.example/a.m3u8\n');
      throw new Error(`unexpected ${url}`);
    });
    fetchMock.mockClear();

    const res = await runSourceSync(NOW + DAY_MS);
    expect(res.checked).toBe(true);
    expect(res.due).toBe(true);
    expect(res.sources.map((s) => s.name)).toEqual(['点播C']);
    expect(res.lastSyncAt).toBe(NOW + DAY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('没有配置任何预置源时不做网络检测', async () => {
    const res = await runSourceSync(NOW);
    expect(res.checked).toBe(false);
    expect(res.due).toBe(false);
    expect(res.sources).toEqual([]);
    expect(res.liveSources).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('状态文件损坏时视为从未同步并重新检测', async () => {
    setPresets([VOD_A], [LIVE_A]);
    fs.writeFileSync(process.env.SOURCE_SYNC_STATE_FILE!, '{broken', 'utf8');
    fetchMock.mockImplementation(async (url: string) => {
      if (url === REPO_COMMIT_URL) return repoOk();
      if (url.includes('vod-a.example')) return json({ list: [] });
      if (url.includes('live-a.example')) return text('#EXTM3U\n#EXTINF:-1,A\nhttps://stream.example/a.m3u8\n');
      throw new Error(`unexpected ${url}`);
    });

    const res = await runSourceSync(NOW);
    expect(res.checked).toBe(true);
    expect(res.sources.map((s) => s.name)).toEqual(['点播A']);
    expect(loadSourceSyncState()?.lastSyncAt).toBe(NOW);
  });
});
