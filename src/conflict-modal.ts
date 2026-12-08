import { esc, formatDateTime, ICONS, openModal, toast } from './api.ts';
import type { ApiData, ApiError } from './api.ts';

export interface ConflictApiError extends ApiError {
  status: 409;
  code: 'CONFLICT';
  current: ApiData;
}

export function isConflictError(err: unknown): err is ConflictApiError {
  if (!(err instanceof Error)) return false;
  const candidate = err as Partial<ApiError>;
  return candidate.status === 409 && candidate.code === 'CONFLICT' && candidate.current != null;
}

export interface DiffRow {
  localText: string | null;
  serverText: string | null;
  localKind: 'same' | 'changed' | 'empty';
  serverKind: 'same' | 'changed' | 'empty';
}

const MAX_LCS_CELLS = 200_000;

/**
 * Aligns local and server lines into side-by-side rows with diff markings.
 * Uses LCS for typical documents and falls back to positional comparison when the matrix would exceed `MAX_LCS_CELLS`.
 */
export function diffLines(localRaw: string, serverRaw: string): DiffRow[] {
  const localLines = localRaw.replace(/\r\n/g, '\n').split('\n');
  const serverLines = serverRaw.replace(/\r\n/g, '\n').split('\n');
  const m = localLines.length;
  const n = serverLines.length;

  if (m * n > MAX_LCS_CELLS) {
    const maxLen = Math.max(m, n);
    const rows: DiffRow[] = [];
    for (let i = 0; i < maxLen; i++) {
      const l = i < m ? localLines[i] : null;
      const s = i < n ? serverLines[i] : null;
      const same = l !== null && s !== null && l === s;
      rows.push({
        localText: l,
        serverText: s,
        localKind: l === null ? 'empty' : same ? 'same' : 'changed',
        serverKind: s === null ? 'empty' : same ? 'same' : 'changed',
      });
    }
    return rows;
  }

  const cols = n + 1;
  const dp = new Uint32Array((m + 1) * cols);
  for (let i = m - 1; i >= 0; i--) {
    const rowOff = i * cols;
    const nextOff = (i + 1) * cols;
    for (let j = n - 1; j >= 0; j--) {
      if (localLines[i] === serverLines[j]) {
        dp[rowOff + j] = dp[nextOff + j + 1] + 1;
      } else {
        const down = dp[nextOff + j];
        const right = dp[rowOff + j + 1];
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  const rows: DiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && localLines[i] === serverLines[j]) {
      rows.push({ localText: localLines[i], serverText: serverLines[j], localKind: 'same', serverKind: 'same' });
      i++;
      j++;
      continue;
    }
    const localBlock: string[] = [];
    const serverBlock: string[] = [];
    while (i < m || j < n) {
      if (i < m && j < n && localLines[i] === serverLines[j]) break;
      if (i < m && (j >= n || dp[(i + 1) * cols + j] >= dp[i * cols + j + 1])) {
        localBlock.push(localLines[i]);
        i++;
      } else {
        serverBlock.push(serverLines[j]);
        j++;
      }
    }
    const paired = Math.max(localBlock.length, serverBlock.length);
    for (let k = 0; k < paired; k++) {
      const l = k < localBlock.length ? localBlock[k] : null;
      const s = k < serverBlock.length ? serverBlock[k] : null;
      rows.push({
        localText: l,
        serverText: s,
        localKind: l === null ? 'empty' : 'changed',
        serverKind: s === null ? 'empty' : 'changed',
      });
    }
  }
  return rows;
}

export interface ConflictFieldDiff {
  label: string;
  localValue: string;
  serverValue: string;
}

export interface ConflictModalOptions {
  entityLabel: string;
  titleLabel?: string;
  localTitle?: string;
  serverTitle?: string;
  bodyLabel?: string;
  localBody?: string;
  serverBody?: string;
  extraFields?: ConflictFieldDiff[];
  serverUpdatedAt?: string | null;
  serverUpdatedBy?: string | null;
  serverVersion?: number | null;
  onReloadLatest: () => void | Promise<void>;
  onOverwrite: () => void | Promise<void>;
}

function renderDiffSide(rows: DiffRow[], side: 'local' | 'server'): string {
  return rows
    .map((row) => {
      const text = side === 'local' ? row.localText : row.serverText;
      const kind = side === 'local' ? row.localKind : row.serverKind;
      const cls =
        kind === 'empty'
          ? 'conflict-diff-line is-empty'
          : kind === 'changed'
            ? side === 'local'
              ? 'conflict-diff-line is-local-diff'
              : 'conflict-diff-line is-server-diff'
            : 'conflict-diff-line';
      const display = text === null ? '' : text === '' ? ' ' : esc(text);
      return `<div class="${cls}">${display}</div>`;
    })
    .join('');
}

export function openConflictModal(opts: ConflictModalOptions): () => void {
  const fields: ConflictFieldDiff[] = [];
  if (opts.titleLabel !== undefined && (opts.localTitle !== undefined || opts.serverTitle !== undefined)) {
    fields.push({
      label: opts.titleLabel,
      localValue: opts.localTitle ?? '',
      serverValue: opts.serverTitle ?? '',
    });
  }
  for (const field of opts.extraFields ?? []) {
    if (field.localValue !== field.serverValue) fields.push(field);
  }

  const hasBody = opts.localBody !== undefined || opts.serverBody !== undefined;
  const bodyRows = hasBody ? diffLines(opts.localBody ?? '', opts.serverBody ?? '') : [];
  const metaParts: string[] = [];
  if (opts.serverUpdatedBy) metaParts.push(`更新者: ${opts.serverUpdatedBy}`);
  if (opts.serverUpdatedAt) metaParts.push(`更新日時: ${formatDateTime(opts.serverUpdatedAt)}`);
  if (opts.serverVersion != null) metaParts.push(`v${opts.serverVersion}`);

  const fieldsHtml =
    fields.length > 0
      ? `<div class="conflict-fields">
          ${fields
            .map((field) => {
              const changed = field.localValue !== field.serverValue;
              return `
                <div class="conflict-field-row">
                  <div class="conflict-field-label">${esc(field.label)}</div>
                  <div class="conflict-compare-grid">
                    <div class="conflict-field-val ${changed ? 'is-local-diff' : ''}">${esc(field.localValue || '(未設定)')}</div>
                    <div class="conflict-field-val ${changed ? 'is-server-diff' : ''}">${esc(field.serverValue || '(未設定)')}</div>
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>`
      : '';

  const bodyDiffHtml = hasBody
    ? `<div class="conflict-body-section">
        <div class="conflict-field-label">${esc(opts.bodyLabel ?? '本文')}</div>
        <div class="conflict-compare-grid">
          <div class="conflict-diff-box">${renderDiffSide(bodyRows, 'local')}</div>
          <div class="conflict-diff-box">${renderDiffSide(bodyRows, 'server')}</div>
        </div>
      </div>`
    : '';

  const html = `
    <div class="conflict-modal-content">
      <div class="conflict-notice" role="alert">
        <div class="conflict-notice-title">${ICONS.clock} ${esc(opts.entityLabel)} は他のメンバーによって更新されています</div>
        <div class="conflict-notice-sub">内容を確認し、最新内容を読み込むか、あなたの編集内容で上書き保存するかを選択してください。</div>
        ${metaParts.length > 0 ? `<div class="conflict-notice-meta">${esc(metaParts.join(' / '))}</div>` : ''}
      </div>

      <div class="conflict-compare-grid conflict-column-headers">
        <div class="conflict-col-head is-local">あなたの編集内容</div>
        <div class="conflict-col-head is-server">サーバーの最新内容</div>
      </div>

      ${fieldsHtml}
      ${bodyDiffHtml}

      <div class="conflict-actions">
        <button type="button" class="btn" id="conflict-reload-btn">最新内容を読み込む (自分の変更を破棄)</button>
        <button type="button" class="btn btn-primary" id="conflict-overwrite-btn">自分の内容で上書き保存する</button>
      </div>
    </div>
  `;

  return openModal('編集の競合が発生しました', html, (dlg, close) => {
    dlg.classList.add('conflict-dialog');
    const reloadBtn = dlg.querySelector<HTMLButtonElement>('#conflict-reload-btn')!;
    const overwriteBtn = dlg.querySelector<HTMLButtonElement>('#conflict-overwrite-btn')!;

    const runAction = async (action: () => void | Promise<void>) => {
      reloadBtn.disabled = true;
      overwriteBtn.disabled = true;
      try {
        close();
        await action();
      } catch (err) {
        toast((err as Error).message || '処理に失敗しました', 'error');
      }
    };

    reloadBtn.onclick = () => {
      void runAction(opts.onReloadLatest);
    };
    overwriteBtn.onclick = () => {
      void runAction(opts.onOverwrite);
    };
  });
}
