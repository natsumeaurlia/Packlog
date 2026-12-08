import '../css/drafts-conflict.css';
import { api, esc, toast, formatDateTime, ICONS, icon, state } from '../api.ts';
import type { ApiData } from '../api.ts';
import { isConflictError, openConflictModal } from '../conflict-modal.ts';
import {
  createDraftSession,
  draftBannerHtml,
  draftStatusHtml,
  draftStore,
  setDraftStatus,
  type DraftRecord,
  type DraftSession,
} from '../drafts.ts';
import type { IconName } from '../icons.ts';
import { bindMarkdownToolbar, renderMarkdown, renderMarkdownToolbarHtml } from '../markdown.ts';

interface DocDraftData {
  icon: string;
  title: string;
  content: string;
}

function isDocDraftDirty(cur: DocDraftData, base: DocDraftData): boolean {
  return cur.icon !== base.icon || cur.title !== base.title || cur.content !== base.content;
}

const DOC_ICONS: readonly IconName[] = ['file', 'folder', 'wiki', 'docs', 'git', 'settings', 'flag', 'calendar', 'checkSquare', 'package'];

function docIconHtml(name: string, size = 15): string {
  return icon(DOC_ICONS.find((allowed) => allowed === name) ?? 'file', size);
}

export async function renderDocuments(container: HTMLElement, projectKey: string) {
  const userId = state.user?.id;
  let docs: ApiData[] = [];
  const requestedDocId = Number(new URLSearchParams(location.search).get('doc')) || null;
  let activeId: number | null = requestedDocId;
  let editMode = false;
  let draftSession: DraftSession | null = null;

  async function load() {
    draftSession?.dispose();
    draftSession = null;
    const res = await api(`/api/projects/${encodeURIComponent(projectKey)}/documents`);
    docs = res.documents || [];
    if ((!activeId || !docs.some((d) => d.id === activeId)) && docs.length > 0) activeId = docs[0].id;
    const current = docs.find((d) => d.id === activeId) || null;

    function buildTree(parentId: number | null = null, depth = 0): string {
      return docs
        .filter((d) => (d.parent_id || null) === parentId)
        .map((d) => {
          const childrenHtml = buildTree(d.id, depth + 1);
          return `
            <div>
              <div class="flex items-center justify-between" style="padding:5px 8px 5px ${10 + depth * 16}px;border-radius:4px;cursor:pointer;${d.id === activeId ? 'background:color-mix(in srgb, var(--link) 9%, #fff);font-weight:700;color:var(--link);' : ''}" data-doc-id="${d.id}">
                <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:inline-flex;align-items:center;gap:6px;">${docIconHtml(d.icon, 14)} ${esc(d.title)}</span>
                <button type="button" class="icon-btn" style="width:22px;height:22px;font-size:12px;" data-add-child="${d.id}" title="子ドキュメントを追加">+</button>
              </div>
              ${childrenHtml}
            </div>
          `;
        })
        .join('');
    }

    let mainHtml = '';
    let docScope = '';
    let docBase: DocDraftData = { icon: 'file', title: '', content: '' };
    let docInitial: DocDraftData = { icon: 'file', title: '', content: '' };
    let restoredDraft: DraftRecord<DocDraftData> | null = null;
    let serverChangedSinceDraft = false;
    let lockUpdatedAt: string | undefined;

    if (editMode && current) {
      docScope = `doc-edit:${current.id}`;
      docBase = {
        icon: String(current.icon || 'file'),
        title: String(current.title || ''),
        content: String(current.content || ''),
      };
      docInitial = { ...docBase };
      lockUpdatedAt = current.updated_at;

      const saved = await draftStore.load<DocDraftData>(userId, docScope);
      if (saved) {
        const merged: DocDraftData = {
          icon: typeof saved.data.icon === 'string' ? saved.data.icon : docBase.icon,
          title: typeof saved.data.title === 'string' ? saved.data.title : docBase.title,
          content: typeof saved.data.content === 'string' ? saved.data.content : docBase.content,
        };
        if (isDocDraftDirty(merged, docBase)) {
          restoredDraft = saved;
          docInitial = merged;
          if (saved.baseUpdatedAt) {
            serverChangedSinceDraft = saved.baseUpdatedAt !== current.updated_at;
            lockUpdatedAt = saved.baseUpdatedAt;
          }
        } else {
          await draftStore.clear(userId, docScope);
        }
      }

      mainHtml = `
        <form id="doc-edit-form" class="card">
          <div class="card-header">
            <span>ドキュメントを編集</span>
            <div class="flex items-center gap-2">
              ${draftStatusHtml('doc-draft-status')}
              <button type="button" class="btn btn-sm" id="doc-cancel-btn">キャンセル</button>
              <button type="submit" class="btn btn-primary btn-sm">保存</button>
            </div>
          </div>
          <div class="card-body">
            ${restoredDraft ? draftBannerHtml({ savedAt: restoredDraft.savedAt, serverChanged: serverChangedSinceDraft, discardBtnId: 'doc-draft-discard-btn' }) : ''}
            <div class="flex gap-2 mb-3">
              <select class="form-control" name="icon" style="width:120px;">
                ${['file', 'docs', 'wiki', 'folder', 'git', 'flag', 'calendar', 'package'].map((k) => `<option value="${k}" ${docInitial.icon === k ? 'selected' : ''}>${k}</option>`).join('')}
              </select>
              <input class="form-control" name="title" value="${esc(docInitial.title)}" required placeholder="タイトル" style="font-size:16px;font-weight:700;" />
            </div>
            <div class="md-editor-box" id="doc-md-editor">
              <textarea name="content" id="doc-content-ta" style="min-height:420px;font-family:ui-monospace,Menlo,monospace;" placeholder="Markdownでドキュメントを記述...（画像貼付/D&D対応）">${esc(docInitial.content)}</textarea>
              <div id="doc-preview-box" class="md-body" style="display:none;padding:16px;min-height:420px;background:#fafafa;"></div>
              ${renderMarkdownToolbarHtml('doc', { mention: false })}
            </div>
          </div>
        </form>
      `;
    } else if (current) {
      mainHtml = `
        <div class="card">
          <div class="card-header" style="padding:14px 20px;">
            <div class="flex items-center gap-2">
              <span class="icon-inline" style="color:var(--accent);">${docIconHtml(current.icon, 19)}</span>
              <span style="font-size:18px;font-weight:700;">${esc(current.title)}</span>
            </div>
            <div class="flex gap-2">
              <button type="button" class="btn-pill" id="doc-edit-btn">${ICONS.edit} 編集</button>
              <button type="button" class="btn-pill" id="doc-add-sub-btn">+ 子ページ</button>
              <button type="button" class="btn-pill" id="doc-del-btn" style="color:#d9383a;">削除</button>
            </div>
          </div>
          <div class="card-body" style="padding:22px 26px;">
            <div class="md-body">${renderMarkdown(current.content || 'まだ内容がありません。「編集」から記述できます。')}</div>
            <div class="text-xs text-muted mt-3" style="padding-top:12px;border-top:1px solid #ececec;">
              最終更新: ${esc(current.updated_by_name || '')} (${esc(formatDateTime(current.updated_at))})
            </div>
          </div>
        </div>
      `;
    } else {
      mainHtml = `
        <div class="card">
          <div class="empty-state" style="padding:56px 24px;">
            <div style="color:#999;margin-bottom:8px;">${icon('docs', 30)}</div>
            <p style="margin:0 0 14px;font-weight:600;color:#333;">ドキュメントがまだありません</p>
            <p class="text-sm text-muted" style="margin:0 0 16px;">階層構造で仕様書・議事録・設計ドキュメントを整理できます。</p>
            <button type="button" class="btn btn-primary" id="doc-empty-create">+ 最初のドキュメントを作成</button>
          </div>
        </div>
      `;
    }

    container.innerHTML = `
      <div class="bl-section-head">
        <span style="font-size:15px;font-weight:700;">ドキュメント</span>
        <button type="button" class="btn-pill" id="doc-new-root">+ ドキュメントを追加</button>
      </div>
      <div class="docs-layout">
        <div class="card" style="padding:10px 8px;">
          <div class="text-xs text-muted" style="padding:4px 10px 8px;font-weight:700;">ツリー (${docs.length})</div>
          ${buildTree() || '<div class="text-xs text-muted" style="padding:12px 10px;">ページなし</div>'}
        </div>
        <div>${mainHtml}</div>
      </div>
    `;

    const createDoc = async (parentId: number | null = null) => {
      const title = prompt('ドキュメントのタイトルを入力してください', '新しいドキュメント');
      if (!title) return;
      const res = await api(`/api/projects/${encodeURIComponent(projectKey)}/documents`, {
        method: 'POST',
        body: { title, parent_id: parentId, content: `# ${title}\n\n` },
      });
      activeId = res.document.id;
      editMode = true;
      load();
    };

    container.querySelector<HTMLElement>('#doc-new-root')!.onclick = () => createDoc(null);
    const emptyBtn = container.querySelector<HTMLElement>('#doc-empty-create');
    if (emptyBtn) emptyBtn.onclick = () => createDoc(null);

    container.querySelectorAll<HTMLElement>('[data-doc-id]').forEach((el) => {
      el.onclick = () => {
        activeId = Number(el.dataset.docId);
        editMode = false;
        load();
      };
    });
    container.querySelectorAll<HTMLElement>('[data-add-child]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        createDoc(Number(btn.dataset.addChild));
      };
    });

    const editBtn = container.querySelector<HTMLElement>('#doc-edit-btn');
    if (editBtn)
      editBtn.onclick = () => {
        editMode = true;
        load();
      };
    const subBtn = container.querySelector<HTMLElement>('#doc-add-sub-btn');
    if (subBtn && current) subBtn.onclick = () => createDoc(current.id);
    const countDescendants = (parentId: number): number =>
      docs.filter((d) => d.parent_id === parentId).reduce((sum, child) => sum + 1 + countDescendants(child.id), 0);

    const delBtn = container.querySelector<HTMLElement>('#doc-del-btn');
    if (delBtn && current) {
      delBtn.onclick = async () => {
        const descendants = countDescendants(current.id);
        const promptText =
          descendants > 0
            ? `ドキュメント「${current.title}」と配下の${descendants}件の子ドキュメントを削除しますか？`
            : `ドキュメント「${current.title}」を削除しますか？`;
        if (!confirm(promptText)) return;
        await api(`/api/projects/${encodeURIComponent(projectKey)}/documents/${current.id}`, { method: 'DELETE' });
        toast('ドキュメントを削除しました');
        activeId = null;
        editMode = false;
        load();
      };
    }

    const cancelBtn = container.querySelector<HTMLElement>('#doc-cancel-btn');
    if (cancelBtn)
      cancelBtn.onclick = () => {
        draftSession?.dispose();
        editMode = false;
        void load();
      };
    const form = container.querySelector<HTMLFormElement>('#doc-edit-form');
    if (form && current) {
      const docTa = container.querySelector<HTMLTextAreaElement>('#doc-content-ta')!;
      const docPrev = container.querySelector<HTMLElement>('#doc-preview-box');
      const statusEl = container.querySelector<HTMLElement>('#doc-draft-status');
      bindMarkdownToolbar(container.querySelector<HTMLElement>('#doc-md-editor')!, docTa, docPrev, 'doc', [], {
        projectKey,
      });

      const readDocDraft = (): DocDraftData => {
        const raw = Object.fromEntries(new FormData(form).entries());
        return {
          icon: String(raw.icon || 'file'),
          title: String(raw.title || ''),
          content: String(raw.content || ''),
        };
      };

      const session = createDraftSession<DocDraftData>({
        userId,
        scope: docScope,
        getData: readDocDraft,
        isDirty: (data) => isDocDraftDirty(data, docBase),
        getMeta: () => (lockUpdatedAt ? { baseUpdatedAt: lockUpdatedAt } : {}),
        onSaved: () => setDraftStatus(statusEl, 'saved'),
        onCleared: () => setDraftStatus(statusEl, 'idle'),
      });
      draftSession = session;
      if (restoredDraft) setDraftStatus(statusEl, 'saved');

      form.addEventListener('input', () => session.schedule());
      form.addEventListener('change', () => session.schedule());

      const discardBtn = container.querySelector<HTMLElement>('#doc-draft-discard-btn');
      if (discardBtn) {
        discardBtn.onclick = async () => {
          session.dispose();
          await draftStore.clear(userId, docScope);
          toast('下書きを破棄して最新の内容に戻しました');
          await load();
        };
      }

      const saveDocument = async (body: Record<string, unknown>, expectedUpdatedAt: string | undefined): Promise<void> => {
        const reqBody = expectedUpdatedAt ? { ...body, expected_updated_at: expectedUpdatedAt } : body;
        try {
          await api(`/api/projects/${encodeURIComponent(projectKey)}/documents/${current.id}`, {
            method: 'PATCH',
            body: reqBody,
          });
          session.dispose();
          await draftStore.clear(userId, docScope);
          toast('ドキュメントを保存しました');
          editMode = false;
          await load();
        } catch (err) {
          if (isConflictError(err)) {
            openConflictModal({
              entityLabel: `ドキュメント「${current.title}」`,
              titleLabel: 'タイトル',
              localTitle: String(body.title || ''),
              serverTitle: String(err.current.title || ''),
              bodyLabel: '本文',
              localBody: String(body.content || ''),
              serverBody: String(err.current.content || ''),
              extraFields: [{ label: 'アイコン', localValue: String(body.icon || ''), serverValue: String(err.current.icon || '') }],
              serverUpdatedAt: err.current.updated_at,
              serverUpdatedBy: err.current.updated_by_name,
              onReloadLatest: async () => {
                session.dispose();
                await draftStore.clear(userId, docScope);
                toast('最新の内容を読み込みました');
                await load();
              },
              onOverwrite: async () => {
                await saveDocument(body, err.current.updated_at);
              },
            });
            return;
          }
          toast((err as Error).message, 'error');
        }
      };

      form.onsubmit = async (e) => {
        e.preventDefault();
        const body = Object.fromEntries(new FormData(form).entries());
        await saveDocument(body, lockUpdatedAt);
      };
    }
  }

  await load();
}
