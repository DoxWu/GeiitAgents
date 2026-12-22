import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, BookOpen, Download, Search, ShieldCheck, Trash2 } from 'lucide-react';
import { DEFAULT_PROFILE, fingerprint, LIMITS, rank, validateProfile,
  type EmbeddingProfile, type LocalIndex, type SearchHit } from '@/localKnowledge/core';
import { advanceJob, emptyIndex, jobSize, omitFile, planJob, type IndexJob, type Step } from '@/localKnowledge/indexJob';
import { commitIndex, commitStep, loadIndex, loadJob, MODEL_CACHE, SESSION_LOCK } from '@/localKnowledge/storage';
import { LocalEmbeddingClient } from '@/localKnowledge/client';
import LocalKnowledgeBackup from '@/components/workbench/LocalKnowledgeBackup';
import LocalKnowledgeAnswer from '@/components/workbench/LocalKnowledgeAnswer';
import EmbeddingProfileForm from '@/components/workbench/EmbeddingProfileForm';
import '@/styles/local-knowledge.css';

async function acquireSession(): Promise<() => void> {
  if (!navigator.locks) throw new Error('当前环境不支持本地任务锁，请使用新版桌面客户端或安全连接下的浏览器。');
  return new Promise((resolve, reject) => {
    void navigator.locks.request(SESSION_LOCK, { ifAvailable: true }, async lock => {
      if (!lock) { reject(new Error('另一个窗口正在使用本地知识库，请先在那里关闭。')); return; }
      await new Promise<void>(release => resolve(release));
    }).catch(reject);
  });
}
export default function LocalKnowledgePage() {
  const indexPassword = useRef<string>();
  const [locked, setLocked] = useState(false);
  const [protectedIndex, setProtectedIndex] = useState(false);
  const [passphrase, setPassphrase] = useState(''), [verify, setVerify] = useState('');
  const [backupBusy, setBackupBusy] = useState(false);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [pending, setPending] = useState<IndexJob | string | null>(null);
  const job = typeof pending === 'string' ? null : pending;
  const pendingRevision = typeof pending === 'string' ? pending : pending?.revision ?? null;
  const [preview, setPreview] = useState(false);
  const [index, setIndex] = useState<LocalIndex | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState(JSON.stringify(DEFAULT_PROFILE, null, 2));
  const [advanced, setAdvanced] = useState(false);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [status, setStatus] = useState('尚未启用，不会下载模型');
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searched, setSearched] = useState(false);
  const [searchedQuestion, setSearchedQuestion] = useState('');
  const [documentScope, setDocumentScope] = useState<string[] | null>(null);
  const client = useRef<LocalEmbeddingClient | null>(null);
  const activeProfile = useRef<EmbeddingProfile>(DEFAULT_PROFILE);
  const release = useRef<(() => void) | null>(null);
  const generation = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const selectedDocuments = new Set(documentScope ?? index?.documents.map(document => document.id) ?? []);
  function changeScope(value: string[] | null) {
    setDocumentScope(value); setHits([]); setSearched(false); setStatus('检索范围已变更，请重新检索');
  }
  useEffect(() => {
    let mounted = true;
    const lifecycle = generation;
    void loadIndex().then(async value => {
      const saved = value && await loadJob(value);
      if (!mounted) return;
      setPending(saved); if (saved && typeof saved !== 'string') setSkipped(saved.skipped);
      setIndex(value); if (value) setDraft(JSON.stringify(value.profile, null, 2)); setLoaded(true);
    }).catch(e => {
      if (!mounted) return;
      if (e?.name === 'LockedIndex') { setProtectedIndex(true); setLocked(true); }
      else setError(String(e));
    });
    return () => { mounted = false; indexPassword.current = undefined; lifecycle.current++; client.current?.stop(); client.current = null; release.current?.(); release.current = null; };
  }, []);
  function stop() {
    generation.current++; client.current?.stop(); client.current = null; release.current?.(); release.current = null;
    setReady(false); setBusy(false); setHits([]); setSearched(false); setStatus(pending ? '已暂停，重新打开后可继续' : '已关闭本地模型；已入库文档和模型缓存保留');
  }
  function showIndex(value: LocalIndex | null) {
    setIndex(value); setHits([]); setSearched(false);
    setDocumentScope(current => current === null || !value ? null : current.filter(id => value.documents.some(document => document.id === id)));
  }
  async function save(value: LocalIndex | null, expected: string | null) {
    const run = generation.current;
    setCommitting(true);
    try {
      await commitIndex(value, expected, indexPassword.current, false, pendingRevision);
      if (run !== generation.current) return;
      if (!value) { indexPassword.current = undefined; setProtectedIndex(false); }
      setPending(null); setSkipped([]); setPreview(false); showIndex(value);
    } finally { setCommitting(false); }
  }
  async function persist(run: number, base: LocalIndex, previous: string | null, step: Step) {
    if (run !== generation.current) return;
    setCommitting(true);
    try {
      await commitStep(base.revision, previous, step, indexPassword.current);
      if (run !== generation.current) return;
      setPending(step.job);
      if (step.index) showIndex(step.index);
    } finally { if (run === generation.current) setCommitting(false); }
  }
  function lockIndex() {
    stop(); indexPassword.current = undefined; setLocked(true); setLoaded(false); setIndex(null);
    setPending(null); setPreview(false);
    setDocumentScope(null); setQuery(''); setSearchedQuestion(''); setSkipped([]); setError('');
    setAdvanced(false); setDraft(JSON.stringify(DEFAULT_PROFILE, null, 2)); setStatus('本机索引已锁定');
  }
  async function protect() {
    if (busy || backupBusy || ready || committing) return;
    const version = generation.current;
    setBusy(true); setError('');
    let unlock: (() => void) | undefined;
    try {
      unlock = await acquireSession();
      if (version !== generation.current) return;
      if (locked) {
        const saved = await loadIndex(passphrase);
        if (!saved) throw new Error('索引已变化，请重新打开本地知识库。');
        if (version !== generation.current) return;
        const unfinished = await loadJob(saved, passphrase);
        if (version !== generation.current) return;
        setPending(unfinished); if (unfinished && typeof unfinished !== 'string') setSkipped(unfinished.skipped);
        indexPassword.current = passphrase; setIndex(saved); setDraft(JSON.stringify(saved.profile, null, 2));
        setLocked(false); setLoaded(true); setStatus('本机索引已解锁，模型未启用。');
      } else if (index && !pending) {
        if (!protectedIndex && (passphrase.length < 8 || passphrase !== verify)) throw new Error('索引口令至少 8 个字符，且两次输入需一致。');
        if (protectedIndex && !window.confirm('取消保护后，此设备的本地索引将以明文保存。继续吗？')) return;
        const next = { ...index, revision: crypto.randomUUID() };
        const password = protectedIndex ? undefined : passphrase;
        await commitIndex(next, index.revision, password, protectedIndex);
        if (version !== generation.current) return;
        indexPassword.current = password;
        setIndex(next); setProtectedIndex(!!password); setStatus(password ? '本机索引已加密，离开页面后需重新解锁。' : '本机索引已取消保护。');
      }
    } catch (e) { setError(e instanceof Error ? e.message : '索引操作失败，原数据保留。'); }
    finally { unlock?.(); setBusy(false); setPassphrase(''); setVerify(''); }
  }
  async function runJob(run: number, worker: LocalEmbeddingClient, base: LocalIndex, initial: IndexJob) {
    let active = base, current: IndexJob | null = initial;
    setPreview(false);
    while (current && run === generation.current) {
      const step = await advanceJob(active, current, worker);
      await persist(run, active, current.revision, step);
      active = step.index ?? active; current = step.job;
    }
    if (run !== generation.current) return;
    setDraft(JSON.stringify(initial.profile, null, 2));
    setStatus(initial.kind === 'rebuild' ? '重建完成，已切换到新索引' : '导入完成 · 本次导入 ' + (initial.published + initial.entries.length) + ' 份 · 跳过 ' + initial.skipped.length + ' 份');
  }
  async function enable(resume?: IndexJob) {
    const run = ++generation.current;
    setBusy(true); setError('');
    try {
      const profile = resume?.profile ?? (pending && index ? index.profile : validateProfile(JSON.parse(draft)));
      // Switching from a search on the old model to a paused rebuild is one session.
      // Releasing and immediately requesting an ifAvailable lock races its asynchronous release.
      if (resume && release.current) {
        client.current?.stop(); client.current = null;
        setReady(false); setHits([]); setSearched(false);
      } else {
        const unlock = await acquireSession();
        if (run !== generation.current) { unlock(); return; }
        release.current = unlock;
      }
      const worker = new LocalEmbeddingClient(message => { if (run === generation.current) setStatus(message); });
      client.current = worker;
      setStatus('正在准备本地模型资源…');
      await worker.init(profile);
      if (run !== generation.current) return;
      if (resume && index) {
        await runJob(run, worker, index, resume);
      } else if (!index || index.fingerprint !== fingerprint(profile)) {
        if (!index?.documents.length) {
          await save(emptyIndex(profile), index?.revision ?? null);
          setStatus('本地 CPU 模型已就绪');
        } else {
          const plan = await planJob(index, profile, worker, null, setStatus, () => run !== generation.current);
          if (!plan || run !== generation.current) return;
          await persist(run, index, null, { job: plan });
          await runJob(run, worker, index, plan);
        }
      } else setStatus('本地 CPU 模型已就绪');
      if (run !== generation.current) return;
      activeProfile.current = profile;
      setReady(true);
    } catch (e) {
      if (run !== generation.current) return;
      client.current?.stop(); client.current = null; release.current?.(); release.current = null;
      setReady(false); setError(e instanceof Error ? e.message : '模型初始化失败'); setStatus('模型已关闭，已保存的索引和进度保留');
    } finally { if (run === generation.current) setBusy(false); }
  }
  async function importFiles(files: File[]) {
    if (!files.length || !client.current || !index || pending || busy) return;
    const run = generation.current;
    setBusy(true); setError(''); setSkipped([]);
    try {
      const plan = await planJob(index, activeProfile.current, client.current, files, setStatus, () => run !== generation.current);
      if (!plan || run !== generation.current) return;
      setSkipped(plan.skipped);
      if (!plan.entries.length) { setStatus('预检结束，没有可添加的文档'); return; }
      await persist(run, index, null, { job: plan });
      if (run !== generation.current) return;
      setPreview(true); setStatus('预检完成，请确认导入范围');
      void navigator.storage?.persist?.().catch(() => false);
    } catch (e) { if (run === generation.current) { setStatus('预检未保存，请重新选择文件'); setError(e instanceof Error ? e.message : '预检失败'); } }
    finally { if (run === generation.current) setBusy(false); }
  }
  async function resumeJob() {
    if (!index || !job || busy || backupBusy) return;
    if (!client.current || index.fingerprint !== job.fingerprint) return enable(job);
    const run = generation.current;
    setBusy(true); setError('');
    try { await runJob(run, client.current, index, job); }
    catch (e) {
      if (run !== generation.current) return;
      stop(); setStatus('处理暂停，已保存的进度可继续'); setError(e instanceof Error ? e.message : '本地索引失败');
    } finally { if (run === generation.current) setBusy(false); }
  }
  async function discardJob(position?: number) {
    if (!index || !pendingRevision || busy || backupBusy) return;
    const file = position !== undefined && job?.entries[position];
    if (!window.confirm(file ? '从待建清单移除“' + file.document.name + '”？' : '清除待建文本和未提交的向量？已入库的文档会保留。')) return;
    const run = generation.current;
    setBusy(true); setError('');
    let unlock: (() => void) | undefined;
    try {
      if (!release.current) unlock = await acquireSession();
      const step = job && position !== undefined ? omitFile(job, position) : { job: null };
      await persist(run, index, pendingRevision, step);
      if (run !== generation.current) return;
      setSkipped(step.job?.skipped ?? []);
      if (step.job) setStatus('已跳过该文件，其余进度保留');
      else { setPreview(false); setDraft(JSON.stringify(index.profile, null, 2)); setStatus('已放弃未完成任务，原索引保留'); }
    } catch (e) { setError(e instanceof Error ? e.message : '清除进度失败'); }
    finally { unlock?.(); setBusy(false); }
  }
  async function search() {
    if (!client.current || !index) return;
    const run = generation.current;
    setBusy(true); setError(''); setHits([]); setSearched(false); setStatus('正在本机检索…');
    try {
      const vector = await client.current.query(query);
      if (run !== generation.current) return;
      setHits(rank(index, activeProfile.current, vector, documentScope === null ? undefined : selectedDocuments));
      setSearchedQuestion(query); setSearched(true); setStatus('检索完成，片段未发送给聊天模型');
    } catch (e) { if (run === generation.current) setError(e instanceof Error ? e.message : '本地查询失败'); }
    finally { if (run === generation.current) setBusy(false); }
  }
  async function remove(documentId?: string) {
    if (!index || !window.confirm((documentId ? '删除这份本地文档和对应向量？' : '删除全部本地文档和索引？模型缓存会保留。')
      + (pending ? '此操作也会清除未完成的任务。' : ''))) return;
    setBusy(true); setError('');
    let unlock: (() => void) | undefined;
    try {
      if (!release.current) unlock = await acquireSession();
      const next = documentId ? { ...index, revision: crypto.randomUUID(), updatedAt: new Date().toISOString(),
        documents: index.documents.filter(d => d.id !== documentId), chunks: index.chunks.filter(c => c.documentId !== documentId) } : null;
      await save(next, index.revision); if (!next) stop(); setStatus('本地文档已删除');
    } catch (e) { setError(e instanceof Error ? e.message : '删除失败'); }
    finally { unlock?.(); setBusy(false); }
  }
  async function clearCache() {
    if (!window.confirm('清除本地向量模型缓存？文档和索引会保留；下次启用需要重新下载。')) return;
    setBusy(true); setError('');
    let unlock: (() => void) | undefined;
    try { unlock = await acquireSession(); await caches.delete(MODEL_CACHE); setStatus('模型缓存已清除，文档与索引保留'); }
    catch (e) { setError(e instanceof Error ? e.message : '清除缓存失败'); }
    finally { unlock?.(); setBusy(false); }
  }
  const remaining = job && jobSize(job.entries);
  return <main className="local-kb">
    <nav><Link to="/workbench"><ArrowLeft size={17} />工作台</Link><Link to="/documents">云端知识库 ↗</Link></nav>
    <header><span className="lk-eyebrow">ON YOUR DEVICE</span><h1><BookOpen />本地知识库</h1>
      <p>把你选择的文档留在本机，按内容查找相关片段。</p></header>
    <div className="lk-notice"><ShieldCheck size={21} /><div>本地文档、向量和设置独立保存，不上传到云端知识库。
      <small>存储位于此浏览器或客户端的数据目录，{protectedIndex ? '索引已加密。' : '索引未加密，同一设备配置下的账号共享。'}清除应用数据会丢失本地库，请保留原文件。可在检索后选择生成模型；云端回答需要单独授权发送片段。</small></div></div>
    {(locked || index) && <details className="lk-card" open={locked || undefined}><summary>本机索引保护 · {locked ? '待解锁' : protectedIndex ? '已加密' : '未加密'}</summary>
      <p className="lk-muted">保护文档、向量与模型设置。索引口令与备份口令独立，忘记后无法解锁。操作前请关闭本机模型。</p>
      {pending && <p className="lk-muted">请先完成或放弃待建任务，再更改口令保护。</p>}
      <fieldset disabled={busy || ready || committing || backupBusy || !!pending} className="lk-backup-fields">
        {(!protectedIndex || locked) && <label>索引口令<input type="password" autoComplete="off" maxLength={256} value={passphrase} onChange={e => setPassphrase(e.target.value)} /></label>}
        {!protectedIndex && <label>确认索引口令<input type="password" autoComplete="new-password" maxLength={256} value={verify} onChange={e => setVerify(e.target.value)} /></label>}
        <button type="button" onClick={() => void protect()}>{locked ? '解锁本机索引' : protectedIndex ? '取消索引加密' : '加密本机索引'}</button>
      </fieldset>
      {protectedIndex && !locked && <button disabled={busy || committing || backupBusy} onClick={lockIndex}>关闭模型并锁定索引</button>}
    </details>}
    <div className="lk-layout"><section className="lk-card">
      <h2>1. 启用本地模型</h2><p>默认 multilingual-e5-small · 384 维 · CPU</p>
      <p className="lk-muted">首次启用下载约 129 MiB 模型资源，请预留至少 500 MiB 存储空间。加载时还需要额外内存。再次进入仍需手动启用，可复用完整缓存。</p>
      <button className="lk-text-button" disabled={ready || busy || !!pending || !loaded} onClick={() => setAdvanced(!advanced)}>{advanced ? '收起' : '自定义兼容 ONNX 模型'}</button>
      {advanced && !pending && <div className="lk-advanced">
        <p className="lk-muted">仅支持公开 Hugging Face 仓库，固定 commit、单文件 q8/fp32 权重、mean/cls pooling，始终 L2 归一化；最大输入 512 tokens。权重 SHA-256 必填。修改后启用会完整重建本地索引，成功前保留原版本。</p>
        <EmbeddingProfileForm draft={draft} disabled={ready || busy} onChange={setDraft} />
        <div className="lk-actions"><button disabled={ready || busy} onClick={() => setDraft(JSON.stringify(DEFAULT_PROFILE, null, 2))}>恢复默认配置</button>
          {index && <button disabled={ready || busy} onClick={() => setDraft(JSON.stringify(index.profile, null, 2))}>使用原索引配置</button>}</div></div>}
      <div className="lk-actions">
        {!ready && !busy && <button className="lk-primary" disabled={!loaded || backupBusy} onClick={() => void enable()}><Download size={16} />{pending ? '启用原模型检索' : '启用模型 / 按配置重建'}</button>}
        {(ready || busy && client.current) && <button disabled={committing || backupBusy} onClick={stop}>{busy ? '取消并关闭模型' : '关闭本地模型'}</button>}
        {!ready && <button disabled={busy || !loaded || backupBusy} onClick={() => void clearCache()}>清除模型缓存</button>}
      </div>
      <p role="status" className="lk-status">{committing ? '正在保存索引…' : status}</p>
      {error && <p role="alert" className="lk-error">{error}</p>}
    </section><section className="lk-card">
      <h2>2. 添加你的文档</h2><p className="lk-muted">Markdown / TXT：UTF-8，2 MiB；PDF：10 MB；DOCX：2 MB；PPTX：5 MB。<br />最多 100 个文件、10 MiB 提取文本、2000 个片段。PDF 不支持扫描件 OCR。</p>
      <p className="lk-muted">剩余 {LIMITS.documents - (index?.documents.length ?? 0)} 个文件 · {(10 - (index?.documents.reduce((n, d) => n + d.bytes, 0) ?? 0) / 1048576).toFixed(1)} MiB 文本 · {LIMITS.chunks - (index?.chunks.length ?? 0)} 个片段。预检成功后在本机暂存提取文本。每 5 份提交一次，长文档每 32 个片段保存进度。</p>
      {pending && <section className="lk-job" aria-label="本机索引任务">
        {job && remaining ? <>
          <strong>{job.kind === 'rebuild' ? '重建索引' : preview ? '确认导入' : '未完成的导入'}</strong>
          <p className="lk-muted">{job.kind === 'rebuild' ? '完成后才会替换原索引。' : '已入库 ' + job.published + ' 份。'}
            待建 {job.entries.length} 份 · {(remaining.bytes / 1024).toFixed(1)} KiB 文本 · {remaining.chunks} 个片段</p>
          <progress aria-label="待建片段进度" value={job.vectors.length} max={remaining.chunks} />
          <small>已保存 {job.vectors.length} / {remaining.chunks} 个待建片段 · {job.profile.repo}</small>
          <details><summary>查看待建文件</summary><ul>{job.entries.map(({ document: d, ends }, n) => <li key={d.id}>
            <span>{d.name} · {(d.bytes / 1024).toFixed(1)} KiB · {ends.length} 段</span>
            {job.kind === 'import' && <button disabled={busy || backupBusy} aria-label={'跳过 ' + d.name} onClick={() => void discardJob(n)}>跳过</button>}
          </li>)}</ul></details>
        </> : <p className="lk-error">无法读取未完成的进度。已入库的文档仍可检索，可放弃原进度后重试。</p>}
        <div className="lk-actions">
          {job && !busy && <button className="lk-primary" disabled={backupBusy} onClick={() => void resumeJob()}>
            {preview && ready ? '开始建立索引' : (ready && job.kind === 'import' ? '' : '启用模型并') + (job.kind === 'rebuild' ? '继续重建' : '继续导入')}
          </button>}
          {!busy && <button disabled={backupBusy} onClick={() => void discardJob()}>放弃未完成任务</button>}
        </div>
      </section>}
      {!!skipped.length && <details open role="alert" className="lk-skipped"><summary>跳过 {skipped.length} 个文件</summary>{skipped.map((message, i) => <p key={i} className="lk-muted">{message}</p>)}</details>}
      <input ref={input} type="file" accept=".md,.markdown,.txt,.pdf,.docx,.pptx" multiple hidden aria-label="选择本地文档" disabled={!ready || busy || !!pending}
        onChange={e => { const files = Array.from(e.target.files ?? []); e.target.value = ''; void importFiles(files); }} />
      <button className="lk-primary" disabled={!ready || busy || !!pending} onClick={() => input.current?.click()}>选择文件并建立索引</button>
      <div className="lk-files">{!index?.documents.length && <p className="lk-empty">尚未添加文档</p>}
        {index?.documents.map(doc => <div className="lk-file" key={doc.id}><div className="lk-file-content" title={doc.name}>{doc.name}<small>{(doc.bytes / 1024).toFixed(1)} KiB 文本</small>
          {!!doc.importWarnings?.length && <details><summary>导入注意事项</summary>{doc.importWarnings.map((warning, n) => <p className="lk-muted" key={n}>{warning}</p>)}</details>}</div>
          <button aria-label={`删除 ${doc.name}`} disabled={busy || backupBusy} onClick={() => void remove(doc.id)}><Trash2 size={16} /></button></div>)}</div>
      {index && <div className="lk-actions"><small>{index.documents.length} 个文件 · {index.chunks.length} 个片段</small>
        <button disabled={busy || backupBusy} onClick={() => void remove()}>删除全部本地文档</button></div>}
    </section></div>
    <section className="lk-card lk-search"><h2>3. 查找相关内容</h2>
      {!!index?.documents.length && <details className="lk-search-scope"><summary>检索文件范围 · {documentScope === null ? '全部文件' : `已选 ${selectedDocuments.size} / ${index.documents.length} 个文件`}</summary>
        <fieldset disabled={busy || committing}><legend>选择要检索的文件</legend>
          <div className="lk-actions"><button type="button" onClick={() => changeScope(null)}>搜索全部文件</button><button type="button" onClick={() => changeScope([])}>清空选择</button></div>
          <div className="lk-scope-files">{index.documents.map(document => <label key={document.id}><input type="checkbox" checked={selectedDocuments.has(document.id)}
            onChange={event => changeScope(event.target.checked ? [...selectedDocuments, document.id] : [...selectedDocuments].filter(id => id !== document.id))} />{document.name}</label>)}</div>
        </fieldset>
      </details>}
      <form onSubmit={e => { e.preventDefault(); void search(); }}><input aria-label="本地检索问题" placeholder="例如：报销需要准备哪些材料？" value={query} maxLength={4096} onChange={e => setQuery(e.target.value)} />
        <button className="lk-primary" disabled={!ready || busy || !index?.chunks.length || !query.trim() || !selectedDocuments.size}><Search size={17} />本地检索</button></form>
      <p className="lk-muted">结果按向量相似度排序，相似度不是答案正确率。请核对原文是否足以回答问题；相关但缺少所问事实的片段仍可能获得高分。片段仅在本页显示。</p>
      {!!index?.documents.length && !selectedDocuments.size && <p className="lk-muted">请至少选择一个检索文件。</p>}
      {!hits.length && <p className="lk-empty">{searched ? '没有可检索的片段' : '启用模型并添加文档后，试着提出一个问题。'}</p>}
      {hits.map((hit, n) => <article className="lk-hit" key={`${hit.documentId}-${hit.start}`}><div><strong>{n + 1}. {hit.name}</strong><span>相似度 {hit.score.toFixed(3)}</span></div>
        <small>字符 {hit.start + 1}–{hit.end} · 入库文本（UTF-16 位置）</small><pre>{hit.text}</pre></article>)}
      {searched && hits.length > 0 && <LocalKnowledgeAnswer key={`${index?.revision}:${searchedQuestion}`} question={searchedQuestion} sources={hits} />}
    </section>
    {!locked && <LocalKnowledgeBackup hasPending={!!pending} onBusy={setBackupBusy} indexPassword={() => indexPassword.current} disabled={!loaded || ready || busy} onRestore={value => {
      setSkipped([]); setIndex(value); setDraft(JSON.stringify(value.profile, null, 2)); setHits([]); setSearched(false); setDocumentScope(null);
      setError(''); setStatus('本地库已恢复，模型尚未启用');
    }} />}
  </main>;
}
