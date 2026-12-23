'use client';

import { api } from './client-api';
import { useAppStore } from './store';
import type { SourceSyncResponse } from './types';

/**
 * 登录后触发一次源同步检测（/api/source-sync）。
 *
 * 服务端负责 7 天节流与真实检测；本函数只做：
 * - 等待 store 从本地恢复后再写回结果，避免预置源合并被 rehydrate 覆盖；
 * - 把清理后的点播/直播预置列表应用到 store（与 /api/status 预置源同一套幂等逻辑）；
 * - 并发去重：同一页面互斥调用共享同一个 Promise。
 *
 * 调用方必须只在已登录时调用；未登录调用服务端会 401（且触发全局登录框）。
 */
let inFlight: Promise<SourceSyncResponse | null> | null = null;

export function checkSourceSync(): Promise<SourceSyncResponse | null> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      await Promise.resolve(useAppStore.persist.rehydrate());
      const res = await api.sourceSync();
      const store = useAppStore.getState();
      if (Array.isArray(res.sources)) store.setEnvSources(res.sources);
      if (Array.isArray(res.liveSources)) store.setLiveEnvSources(res.liveSources);
      return res;
    } catch (err) {
      // 自动检测失败不打断登录后的正常使用；服务端已记录/保持旧列表
      console.warn(
        '[LibreTV] iptv-org 源自动同步检测失败：',
        err instanceof Error ? err.message : err
      );
      return null;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}
