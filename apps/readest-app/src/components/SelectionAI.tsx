import { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  askSelection,
  getConnectionInfo,
  removeConnection,
  saveConnection,
  tasks,
  type Task,
} from '@/services/ai/selection';

export function SelectionAI({ text, onClose }: { text?: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const active = useRef<AbortController | null>(null);
  const [baseUrl, setBase] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setKey] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(true);
  const [editing, setEditing] = useState(!text);
  const [result, setResult] = useState('');
  const [running, setRunning] = useState(false);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    let disposed = false;
    getConnectionInfo()
      .then((info) => {
        if (disposed) return;
        if (info) {
          setBase(info.baseUrl);
          setModel(info.model);
          setSaved(true);
        } else setEditing(true);
      })
      .catch(() => {
        if (!disposed) {
          setEditing(true);
          setResult('无法读取安全存储。');
        }
      })
      .finally(() => {
        if (!disposed) setBusy(false);
      });
    return () => {
      disposed = true;
      active.current?.abort();
      node.close();
    };
  }, []);
  async function persist(remove: boolean) {
    setBusy(true);
    try {
      if (remove) {
        await removeConnection();
        setBase('');
        setModel('');
      } else await saveConnection({ baseUrl, model, apiKey });
      setKey('');
      setSaved(!remove);
      setEditing(remove || !text);
      setResult(remove ? '已清除连接。' : '已保存到系统安全存储。');
    } catch (error) {
      setResult((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function run(task: Task) {
    if (!text || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setRunning(true);
    setResult('');
    const timer = setTimeout(() => controller.abort('timeout'), 60000);
    try {
      setResult(await askSelection(task, text, controller.signal));
    } catch (error) {
      setResult(
        controller.signal.aborted
          ? controller.signal.reason === 'timeout'
            ? '请求超时。'
            : '已取消。'
          : (error as Error).message,
      );
    } finally {
      clearTimeout(timer);
      active.current = null;
      setRunning(false);
    }
  }
  return createPortal(
    <dialog
      ref={dialog}
      className='modal'
      aria-label='选文 AI'
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div className='modal-box space-y-4'>
        <div className='flex items-center justify-between'>
          <strong>选文 AI · OpenAI 兼容接口</strong>
          <button className='btn btn-sm btn-ghost' onClick={onClose}>
            关闭
          </button>
        </div>
        {editing ? (
          <fieldset disabled={busy} className='space-y-3'>
            <label className='block'>
              Base URL
              <input
                dir='ltr'
                className='input w-full rtl:text-right'
                autoCapitalize='none'
                placeholder='https://example.org/v1'
                value={baseUrl}
                onChange={(e) => setBase(e.target.value)}
              />
            </label>
            <label className='block'>
              模型
              <input
                className='input w-full'
                autoCapitalize='none'
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
            </label>
            <label className='block'>
              API Key
              <input
                className='input w-full'
                type='password'
                autoComplete='new-password'
                placeholder={saved ? '留空沿用原密钥，换地址须重填' : ''}
                value={apiKey}
                onChange={(e) => setKey(e.target.value)}
              />
            </label>
            <div className='flex gap-2'>
              <button className='btn btn-primary' onClick={() => persist(false)}>
                保存
              </button>
              <button className='btn' onClick={() => persist(true)}>
                清除连接
              </button>
            </div>
          </fieldset>
        ) : (
          saved && (
            <>
              <button
                className='btn btn-ghost h-auto break-all'
                disabled={running}
                onClick={() => setEditing(true)}
              >
                {model} · {baseUrl} · 修改
              </button>
              <p className='text-sm'>点击操作后，仅将以下选文和任务指令发送到此服务。</p>
              <blockquote className='max-h-32 overflow-auto whitespace-pre-wrap select-text'>
                {text}
              </blockquote>
              <div className='flex flex-wrap gap-2'>
                {running ? (
                  <button className='btn' onClick={() => active.current?.abort()}>
                    取消
                  </button>
                ) : (
                  (Object.keys(tasks) as Task[]).map((task) => (
                    <button className='btn' key={task} onClick={() => run(task)}>
                      {task}
                    </button>
                  ))
                )}
              </div>
            </>
          )
        )}
        <div role='status' className='whitespace-pre-wrap break-words select-text'>
          {busy ? '处理中…' : running ? '请求中…' : result}
        </div>
      </div>
    </dialog>,
    document.body,
  );
}
