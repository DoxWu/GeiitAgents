import { useEffect, useState } from 'react';
import { ACCOUNT_MODEL_ID, useWorkbenchStore } from '@/store/workbenchStore';
import type { ModelProfile } from '@/types/workbench';

export const connectionMode = (mode: ModelProfile['mode']) =>
  mode === 'local' ? '本机直连' : mode === 'direct' ? '自购 API 直连' : '云端临时转发';

/** The choice is local to the editor, never inferred from the file type. */
export function useVisionChoice(profileId: string, hasImages: boolean, revoke: (allowed: boolean) => void) {
  const { accountModel: account, profiles, standaloneVision } = useWorkbenchStore();
  const profile = profiles.find(p => p.id === profileId);
  const [selected, setSelected] = useState<string>();
  const available = hasImages && profileId === ACCOUNT_MODEL_ID ? account?.visionModel : undefined;
  const only = hasImages && !account ? standaloneVision?.visionModel : undefined;
  const chosen = profileId === ACCOUNT_MODEL_ID && only ? only : available && selected === available ? selected : undefined;
  useEffect(() => { setSelected(undefined); revoke(false); }, [available, only, account?.userId, standaloneVision?.userId, profileId, profile, revoke]);
  const blocked = profileId === ACCOUNT_MODEL_ID ? !account && !only : !!profileId && !profile;
  const state = profile?.capabilities?.vision?.state;
  const control = blocked ? <p className="text-xs text-danger" role="status">
    {profileId === ACCOUNT_MODEL_ID && standaloneVision ? '账号视觉模型需要图片。请添加图片并取消仅文字，或另选文字模型。' : '此模型连接不可用，请重新选择。'}
  </p> : available ? <label className="flex items-start gap-2 text-xs">
    <input type="checkbox" checked={!!chosen} onChange={e => { revoke(false); setSelected(e.target.checked ? available : undefined); }} />
    使用账号视觉模型 · {available}（替代 {account?.model}）
  </label> : hasImages && profile ? <p className="text-xs text-ink-secondary">
    {connectionMode(profile.mode)} · {state === 'supported' ? '此连接已通过图片理解测试。' : state === 'unsupported' ? '此连接未通过图片理解测试，建议换用支持图片的连接。' : '此连接的图片理解能力尚未验证，可在模型连接中测试。'}
  </p> : null;
  const option = blocked ? <option value={profileId} disabled>当前连接不可用，请重新选择</option>
    : only ? <option value={ACCOUNT_MODEL_ID}>账号视觉模型 · {only}（仅图文）</option> : null;
  return { control, option, blocked, input: chosen ? { accountVision: chosen } : {} };
}
