import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { onLibraryDeparture } from '@/services/sync/providers/sftp/profileLifecycle';
import { inspectApprovedLibrary } from '@/services/sync/providers/sftp/qualification';
import type { LocalStore } from '@/services/sync/file/localStore';

// This build can inspect synthetic snapshots only. Never mount the user's store.
const isolated = new Proxy({} as LocalStore, {
  get() {
    throw new Error('Local books unavailable in trial');
  },
});
const actions = [
  ['createJump', '创建跳板密钥'],
  ['createTarget', '创建目标密钥'],
  ['read', '读取测试索引'],
  ['sync', '写入并回读本机样本'],
  ['removeJump', '删除跳板密钥'],
  ['removeTarget', '删除目标密钥'],
] as const;

export default function SFTPTrial() {
  const [config, setConfig] = useState(
    'Host relay\n HostName relay.invalid\n User trial_jump\n Port 22\n IdentitiesOnly yes\nHost trial\n HostName 127.0.0.1\n User trial_sftp\n Port 2222\n ProxyJump relay\n IdentitiesOnly yes',
  );
  const [jump, setJump] = useState('');
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const active = useRef<AbortController | null>(null);
  const cancel = async () => {
    active.current?.abort();
    await invoke('sftp_invalidate_profile');
  };
  useEffect(() => {
    const remove = onLibraryDeparture(cancel);
    return () => {
      remove();
      void cancel().catch(() => {});
    };
  }, []);
  async function run(action: string) {
    if (active.current) return;
    const request = new AbortController();
    active.current = request;
    setBusy(true);
    setStatus('请在系统窗口中逐项核对。');
    try {
      const snapshot = await invoke<{ body: string; revision: string } | null>('sftp_trial', {
        config,
        jump: jump.trim(),
        target: target.trim(),
        action,
      });
      if (request.signal.aborted) throw Error();
      if (snapshot) {
        const index = await inspectApprovedLibrary(
          async () => ({ readLibrary: async () => snapshot, close: async () => {} }),
          isolated,
          request.signal,
        );
        setStatus('已回读 · ' + (index.books.map((b) => b.hash).join(' / ') || '空测试库'));
      } else setStatus('本机密钥操作完成');
    } catch {
      setStatus('已取消或验证失败。请核对专用身份、两端指纹、连接与测试检查点。');
    } finally {
      active.current = null;
      setBusy(false);
    }
  }
  return (
    <details className='p-3'>
      <summary>私测 · SFTP 合成书库</summary>
      <p>
        仅用专用账户。粘贴 SSH Config 子集，目标别名
        trial，切勿粘贴私钥。两端指纹须从独立可信渠道取得。关闭设置即结束。
      </p>
      <fieldset disabled={busy} className='flex flex-col gap-2'>
        <textarea
          aria-label='SSH Config'
          className='textarea h-52 w-full'
          value={config}
          onChange={(e) => setConfig(e.target.value)}
          autoCapitalize='off'
          spellCheck={false}
        />
        <input
          aria-label='跳板指纹'
          className='input w-full'
          placeholder='跳板 SHA256:…'
          value={jump}
          onChange={(e) => setJump(e.target.value)}
        />
        <input
          aria-label='目标指纹'
          className='input w-full'
          placeholder='目标 SHA256:…'
          value={target}
          onChange={(e) => setTarget(e.target.value)}
        />
        {actions.map(([id, label]) => (
          <button className='btn' key={id} disabled={!jump || !target} onClick={() => void run(id)}>
            {label}
          </button>
        ))}
      </fieldset>
      {busy && (
        <button className='btn' onClick={() => void cancel().catch(() => setStatus('取消未确认'))}>
          取消
        </button>
      )}
      <p role='status'>{status}</p>
    </details>
  );
}
