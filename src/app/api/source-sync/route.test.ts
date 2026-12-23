import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const runSourceSync = vi.hoisted(() => vi.fn());

vi.mock('@/lib/source-sync', () => ({ runSourceSync }));

import { POST } from './route';
import { SESSION_COOKIE, signSession } from '@/lib/auth';

function makeRequest(withSession: boolean): Request {
  const headers: Record<string, string> = {};
  if (withSession) headers.cookie = `${SESSION_COOKIE}=${signSession().token}`;
  return new Request('https://local.test/api/source-sync', { method: 'POST', headers });
}

beforeAll(() => {
  process.env.PASSWORD = 'test-password';
  delete process.env.PROXY_SECRET;
});

afterEach(() => {
  runSourceSync.mockReset();
  process.env.PASSWORD = 'test-password';
});

describe('POST /api/source-sync', () => {
  it('未登录直接 401，不触发上游检测', async () => {
    const res = await POST(makeRequest(false));
    expect(res.status).toBe(401);
    expect(runSourceSync).not.toHaveBeenCalled();
  });

  it('已登录时执行检测并返回结果', async () => {
    const payload = {
      checked: true,
      due: true,
      updated: false,
      sources: [],
      liveSources: [],
      removedSources: [],
      removedLiveSources: [],
      lastSyncAt: 1,
    };
    runSourceSync.mockResolvedValue(payload);

    const res = await POST(makeRequest(true));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    await expect(res.json()).resolves.toEqual(payload);
    expect(runSourceSync).toHaveBeenCalledTimes(1);
  });

  it('服务器未配置密码时返回 503', async () => {
    delete process.env.PASSWORD;
    const res = await POST(makeRequest(true));
    expect(res.status).toBe(503);
    expect(runSourceSync).not.toHaveBeenCalled();
  });
});
