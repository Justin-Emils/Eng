/**
 * 头像云同步(Supabase Storage)。
 *
 * 报告缺口:「头像图片不同步 —— 相册头像只存 file://,pushProfile 显式跳过;
 * 云端 avatars bucket 与四条 RLS 策略完全是死配置」。
 *
 * 做法:
 *   · 上传:把本地裁好的 1:1 图片 PUT 到 `avatars/<userId>/avatar.<ext>`,
 *     然后把**公开 URL** 写进 profiles.avatar —— 其他设备下载头像时不再依赖本机文件;
 *   · 下载:登录/换机后若本机头像是默认值而云端有 URL,就把图下到本地文档目录,
 *     保持"本地文件优先"的渲染逻辑不变;
 *   · 失败静默:没建 bucket、断网、没登录都只是不同步,不影响本地头像。
 *
 * 前置条件(控制台执行一次):
 *   insert into storage.buckets (id, name, public)
 *   values ('avatars', 'avatars', true)
 *   on conflict (id) do nothing;
 *   -- 允许用户写自己的目录
 *   create policy "avatars_write_own" on storage.objects for insert
 *     with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);
 */

import { Directory, File, Paths } from 'expo-file-system';

import { SUPABASE_KEY, SUPABASE_URL } from '@/config/backend';
import { fetchWithTimeout } from '@/domain/net';

const BUCKET = 'avatars';
/** 头像目录(与 domain/avatar.ts 共用) */
function avatarDir(): Directory {
  const dir = new Directory(Paths.document, 'avatars');
  if (!dir.exists) dir.create({ intermediates: true });
  return dir;
}

/** 把 file:// 读成 base64(Storage 上传用) */
async function fileToBase64(file: File): Promise<string> {
  const bytes = await file.bytes();
  // 分段转,避免大数组一次性 btoa 爆栈
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function extOf(uri: string): string {
  const m = /\.([a-z0-9]+)(?:\?|$)/i.exec(uri);
  const ext = (m?.[1] ?? 'jpg').toLowerCase();
  return ['png', 'webp', 'jpg', 'jpeg'].includes(ext) ? ext : 'jpg';
}

function mimeOf(ext: string): string {
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  return 'image/jpeg';
}

/**
 * 上传本地头像到云端,返回公开 URL(失败返回 null)。
 * @param accessToken 当前登录用户的 access token(Storage 走用户身份 + RLS)
 */
export async function uploadAvatar(
  accessToken: string,
  userId: string,
  localUri: string,
): Promise<string | null> {
  try {
    const ext = extOf(localUri);
    const objectPath = `${userId}/avatar.${ext}`;
    const file = new File(localUri);
    if (!file.exists) return null;
    const base64 = await fileToBase64(file);

    const res = await fetchWithTimeout(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${objectPath}`, {
      timeoutMs: 20_000,
      method: 'POST',
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': mimeOf(ext),
        'x-upsert': 'true',
      },
      body: base64,
    });
    if (!res.ok) return null;
    return `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${objectPath}`;
  } catch {
    return null;
  }
}

/**
 * 下载云端头像到本地(换手机后使用)。
 * @returns 本地 file:// URI;失败返回 null
 */
export async function downloadAvatar(remoteUrl: string, userId: string): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(remoteUrl, { timeoutMs: 20_000 });
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    const ext = extOf(remoteUrl);
    const target = new File(avatarDir(), `cloud-${userId}.${ext}`);
    target.write(new Uint8Array(buf));
    return target.uri;
  } catch {
    return null;
  }
}

/** 当前本机是否是"还没有头像"(默认 emoji) */
export function isDefaultAvatar(avatar: string): boolean {
  return !/^(file|content|https?|data|ph):/i.test(avatar);
}