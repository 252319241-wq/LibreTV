import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { runSourceSync } from '@/lib/source-sync';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 登录后的源自动同步检测。
 * 必须鉴权：未登录不会触发任何上游请求（未登录时不处理）。
 * 满 7 天才真正访问 iptv-org 与已配置源；其余请求直接返回本地状态。
 */
export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const result = await runSourceSync();
  return NextResponse.json(result, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
